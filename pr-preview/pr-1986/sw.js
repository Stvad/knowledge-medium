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
		buildId: "bb89c4872986-be8061a7",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1986/\":\"b24e0281bfa57c8a\",\"/knowledge-medium/pr-preview/pr-1986/index.html\":\"b24e0281bfa57c8a\",\"/knowledge-medium/pr-preview/pr-1986/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1986/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1986/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1986/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1986/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1986/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1986/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-1986/assets/FacadeVFS-sb1OgtPT.js\":\"bc4790b7a04fc648\",\"/knowledge-medium/pr-preview/pr-1986/assets/OPFSCoopSyncVFS-D37eEfit.js\":\"dec4b3070125aa80\",\"/knowledge-medium/pr-preview/pr-1986/assets/OPFSWriteAheadVFS-BVpzUQFq.js\":\"f2a42900741fb712\",\"/knowledge-medium/pr-preview/pr-1986/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1986/assets/wa-sqlite-CkVft3U6.js\":\"480d0c8ce6dad054\",\"/knowledge-medium/pr-preview/pr-1986/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1986/assets/wa-sqlite-async-CLXc09lG.js\":\"d64f4c423e252143\",\"/knowledge-medium/pr-preview/pr-1986/assets/worker-B8YqJkA5.js\":\"28a8d2ddec4745fd\",\"/knowledge-medium/pr-preview/pr-1986/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1986/chunks/app-KZAixYRx.js\":\"e2bc8d892c9043e7\",\"/knowledge-medium/pr-preview/pr-1986/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1986/index.js\":\"75d71f3cd3efb251\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1986/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1986/assets/AccessHandlePoolVFS-CbU6kuGd.js\":\"f3a75f7519bf0585\",\"/knowledge-medium/pr-preview/pr-1986/assets/IDBBatchAtomicVFS-D4HeU7gg.js\":\"cf478eac9dc79bd5\",\"/knowledge-medium/pr-preview/pr-1986/assets/MemoryVFS-BFDblaor.js\":\"f4ac677e0f354ed4\",\"/knowledge-medium/pr-preview/pr-1986/assets/SimpleOpfsFileSystem-B0BIcvDm.js\":\"4e0bcd4112c9333c\",\"/knowledge-medium/pr-preview/pr-1986/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1986/assets/mc-wa-sqlite-async-CG94XOVb.js\":\"ad94e4286f8cc717\",\"/knowledge-medium/pr-preview/pr-1986/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1986/assets/mc-wa-sqlite-mwjSwYCZ.js\":\"5c508a957179fb41\",\"/knowledge-medium/pr-preview/pr-1986/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1986/chunks/AccessHandlePoolVFS-Ct-5vYOJ.js\":\"e61b2fc507ec75d5\",\"/knowledge-medium/pr-preview/pr-1986/chunks/FacadeVFS-CWazmsmF.js\":\"efc7f3938dd3dd09\",\"/knowledge-medium/pr-preview/pr-1986/chunks/IDBBatchAtomicVFS-DLfYycIq.js\":\"68cd8d19aa0dc702\",\"/knowledge-medium/pr-preview/pr-1986/chunks/MemoryVFS-Dc3a1bhD.js\":\"e147ad0586a22782\",\"/knowledge-medium/pr-preview/pr-1986/chunks/OPFSCoopSyncVFS-B0L3IRE5.js\":\"38e141dbe1d57685\",\"/knowledge-medium/pr-preview/pr-1986/chunks/OPFSWriteAheadVFS-DpApO3KI.js\":\"b933087ace3366a3\",\"/knowledge-medium/pr-preview/pr-1986/chunks/Preview-Bfll561B.js\":\"11a8e7a76c7efa79\",\"/knowledge-medium/pr-preview/pr-1986/chunks/SimpleOpfsFileSystem-CF0R8bLA.js\":\"ab141e4bf787d674\",\"/knowledge-medium/pr-preview/pr-1986/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1986/chunks/card-Dbjdkj5R.js\":\"00bd485485167592\",\"/knowledge-medium/pr-preview/pr-1986/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1986/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1986/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1986/chunks/dist-ZPaLB3g6.js\":\"223502f67103032d\",\"/knowledge-medium/pr-preview/pr-1986/chunks/freezeExtensionImports-CjMOS2YJ.js\":\"6ed9668e6a0a5a2c\",\"/knowledge-medium/pr-preview/pr-1986/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1986/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1986/chunks/mc-wa-sqlite-DeMmUI0W.js\":\"effad359eb84cf87\",\"/knowledge-medium/pr-preview/pr-1986/chunks/mc-wa-sqlite-async-CfFF5oz6.js\":\"03547a1ba5e1e2ce\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-24YHAN1L.js\":\"da4ee4a439b27df7\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-BAnfQwo5.js\":\"fb2c616007ecd95f\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-B_YiQMG3.js\":\"df8d0e72368d0216\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-BwFvt80_.js\":\"7e864113ad93a515\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-DbdtkXTd.js\":\"35ef49260ea75487\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-LyxI69iB.js\":\"4114bde10099e7d6\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-SxHzK0vB.js\":\"182cb42bd0f9c73d\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-dom-server-legacy.browser.production-XB7XdJog.js\":\"360f25e2da28e9f4\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-dom-server.browser.production-DjBilgDR.js\":\"97e220e71f43349f\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-dom-server.edge.production-DOLGkZBp.js\":\"5041a7024a9b5877\",\"/knowledge-medium/pr-preview/pr-1986/chunks/react-eyJYvw97.js\":\"9716ea3bf63bee6b\",\"/knowledge-medium/pr-preview/pr-1986/chunks/server.browser-CJ5nxgK6.js\":\"1476c42b3290f825\",\"/knowledge-medium/pr-preview/pr-1986/chunks/textarea-DHCNGhzu.js\":\"746c99250389b67c\",\"/knowledge-medium/pr-preview/pr-1986/chunks/ui-mfBnWDMi.js\":\"45d0e7d5832a247d\",\"/knowledge-medium/pr-preview/pr-1986/chunks/wa-sqlite-BeSg-iKN.js\":\"1aa2ca4cddffad52\",\"/knowledge-medium/pr-preview/pr-1986/chunks/wa-sqlite-async-Cs9yBc3C.js\":\"d1ebc1054d8cfd48\",\"/knowledge-medium/pr-preview/pr-1986/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1986/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-1986/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1986/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1986/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1986/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1986/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1986/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1986/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1986/src/App.js\":\"a7f65c4031533dec\",\"/knowledge-medium/pr-preview/pr-1986/src/appUpdate.js\":\"0a82f3350d948998\",\"/knowledge-medium/pr-preview/pr-1986/src/appVersion.js\":\"f333bd7f9808ce2b\",\"/knowledge-medium/pr-preview/pr-1986/src/bootstrap/initialLayout.js\":\"3b919e8eff3d5b8f\",\"/knowledge-medium/pr-preview/pr-1986/src/bootstrap/openWorkspaceData.js\":\"64d5a6ba7f994107\",\"/knowledge-medium/pr-preview/pr-1986/src/bootstrap/resolveWorkspace.js\":\"f43aa3dbf62d8cad\",\"/knowledge-medium/pr-preview/pr-1986/src/bootstrap/workspaceBootstrap.js\":\"c5ea64dc6a52c0ea\",\"/knowledge-medium/pr-preview/pr-1986/src/components/BlockComponent.js\":\"5c7cda03829aca75\",\"/knowledge-medium/pr-preview/pr-1986/src/components/BlockCrumbs.js\":\"b06e077d33dbff64\",\"/knowledge-medium/pr-preview/pr-1986/src/components/BlockEditor.js\":\"3fe0a3d96d5c9751\",\"/knowledge-medium/pr-preview/pr-1986/src/components/BlockLoadingPlaceholder.js\":\"60d00c33ecf3ddae\",\"/knowledge-medium/pr-preview/pr-1986/src/components/BlockProperties.js\":\"c261ca0c5172a798\",\"/knowledge-medium/pr-preview/pr-1986/src/components/BlockSearchPicker.js\":\"047a4677854e53a6\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ConfirmBulkDeleteDialog.js\":\"5643ca27b2bf7692\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ConsentDialog.js\":\"d743ac3874cc9d51\",\"/knowledge-medium/pr-preview/pr-1986/src/components/DividerHandle.js\":\"ab5208e41a8d9ac4\",\"/knowledge-medium/pr-preview/pr-1986/src/components/DraftEditor.js\":\"a37392781906335d\",\"/knowledge-medium/pr-preview/pr-1986/src/components/GutterPill.js\":\"19ab4c623087cc39\",\"/knowledge-medium/pr-preview/pr-1986/src/components/Header.js\":\"15abef9f1dbaddf9\",\"/knowledge-medium/pr-preview/pr-1986/src/components/LazyBlockComponent.js\":\"7da4f3df4afe4cf4\",\"/knowledge-medium/pr-preview/pr-1986/src/components/Login.js\":\"da6afd79f6066a06\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ZoomableSurface.js\":\"743803b5d0772687\",\"/knowledge-medium/pr-preview/pr-1986/src/components/editModeKeepalive.js\":\"664981c0fe908077\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyDisplay/PropertyDisplayScope.js\":\"42a1c7727a2c4fa9\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"770f50ef11bc5dfb\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/RefPropertyEditor.js\":\"7dc35baac33665c6\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/RefTargetTypePicker.js\":\"fc482ea2c812d0ec\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/SelectPropertyEditor.js\":\"1788f7a7cb491f97\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/TypesPropertyEditor.js\":\"5020ed22d0e725de\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/defaults.js\":\"1b9b30d3da1a46e2\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/kernelValuePresets.js\":\"f496c6b30cf8b05a\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/selectablePresets.js\":\"e969e7ef44b4368d\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyEditors/typesPropertyUi.js\":\"5621ce6659fc8064\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/AddPropertyForm.js\":\"cf7e877a725ee329\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/PropertyPicker.js\":\"fe393ab1cce37177\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/PropertyRow.js\":\"a82be7fd4f58c931\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/Rows.js\":\"b7f516f59c78a67c\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/actions.js\":\"c55facd0fc08b1a9\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/declarationOnly.js\":\"8d420284bfa2e505\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/layout.js\":\"02233b7e46554d79\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/model.js\":\"4fade82d48298d4b\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/shapeUi.js\":\"3edf4604c9f21036\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/shapes.js\":\"6db7c7f985918317\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/usePropertyEditingActivation.js\":\"aa109c14b7f87a60\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanel/visibility.js\":\"92e25f657889a7d0\",\"/knowledge-medium/pr-preview/pr-1986/src/components/propertyPanelSections.js\":\"f5582258f73f0c02\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/BlockEmbed.js\":\"08a49fe146731158\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/BlockLink.js\":\"0fe2327c85f09e2e\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/BlockRef.js\":\"7cefe08c8bda5b1e\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/CompactReferenceLink.js\":\"0196b7b7db91e460\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/ReferenceLink.js\":\"2f229861d37fb12c\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/cycleGuard.js\":\"ee5b2feee3d10dc1\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/cycleGuardContext.js\":\"8329d7dfb17c8654\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/linkInteraction.js\":\"3126642320ecd2ae\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/referenceLayout.js\":\"453574a75f997849\",\"/knowledge-medium/pr-preview/pr-1986/src/components/references/useBlockRefAncestors.js\":\"9f63ce846fb681ef\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/BlockGutter.js\":\"d04fc4575433b81d\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/BlockInfoDialog.js\":\"56ab0ee9621bbd6e\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/BlockReadText.js\":\"acc780ae283a3f44\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/BlockTypeBlockRenderer.js\":\"a42d76de03ed2b10\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/BulletHoverCard.js\":\"255ac1c9fbe3ae2b\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/CodeMirrorContentRenderer.js\":\"b818fdd958365e9c\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f5c102e39b22551f\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/ColumnResizeHandles.js\":\"270586dd58ecab8f\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b246f65c59765c23\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/DefaultBlockRenderer.js\":\"370f930ac72d114b\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/LayoutRenderer.js\":\"4c9255615216cf11\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/MarkdownContentRenderer.js\":\"1121d60e4afa16b1\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/MissingDataRenderer.js\":\"7f99351e7ac3fd3e\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/PanelRenderer.js\":\"c5f1d3d1f33767df\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/PropertySchemaBlockRenderer.js\":\"36b63d63c6e5f27b\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/TopLevelRenderer.js\":\"0433df0df3df5680\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/blockGutterMode.js\":\"c7adcff78ce2ac3c\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/blockTitleText.js\":\"dcebf69ec8bd6459\",\"/knowledge-medium/pr-preview/pr-1986/src/components/renderer/layoutRootContext.js\":\"d188fea738845e13\",\"/knowledge-medium/pr-preview/pr-1986/src/components/typeChip/TypeChip.js\":\"b8af09555a515080\",\"/knowledge-medium/pr-preview/pr-1986/src/components/typeChip/chipStyle.js\":\"5ed6f7abb1ed5021\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/anchored-floating.js\":\"4ee88b191fbc1de9\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/button.js\":\"6bcbfd5892af36fc\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/card.js\":\"2a0806ff5438f99a\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/checkbox.js\":\"ecd5b823fbbeba77\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/collapsible.js\":\"43371bb159d928f6\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/command.js\":\"93226eddfa792133\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/context-menu.js\":\"06b521787135a898\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/dialog.js\":\"6f8a95c31dc06d09\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/dropdown-menu.js\":\"f11ce9bd11c002cb\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/floating-listbox.js\":\"5e14664c1edde7aa\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/index.js\":\"1c9a53a87023245a\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/input.js\":\"62b72e92bc08cc88\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/kbd.js\":\"2f0a14246c5d4ca0\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/label.js\":\"73006b1a59af4f6f\",\"/knowledge-medium/pr-preview/pr-1986/src/components/ui/textarea.js\":\"71f36f082fc2ba4b\",\"/knowledge-medium/pr-preview/pr-1986/src/components/useEditModeYieldKeepalive.js\":\"2ba03338624d1c67\",\"/knowledge-medium/pr-preview/pr-1986/src/components/util/BootFallback.js\":\"512fed32218198e3\",\"/knowledge-medium/pr-preview/pr-1986/src/components/util/FocusedRowLazyMount.js\":\"8d5cdb770db7a3bd\",\"/knowledge-medium/pr-preview/pr-1986/src/components/util/LazyViewportMount.js\":\"1d16547a6d487b27\",\"/knowledge-medium/pr-preview/pr-1986/src/components/util/LocalDbCorruptionFallback.js\":\"17b7ff015fb8d8bd\",\"/knowledge-medium/pr-preview/pr-1986/src/components/util/error.js\":\"647a1f47dbc1df98\",\"/knowledge-medium/pr-preview/pr-1986/src/components/util/lazyMountRegistry.js\":\"e53ab1f3da713bfc\",\"/knowledge-medium/pr-preview/pr-1986/src/components/util/suspense.js\":\"e30bdad675abf264\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/CreateWorkspaceDialog.js\":\"547dca64d8940046\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/PendingInvitations.js\":\"ad35a31b7132455d\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/SyncProgress.js\":\"53c18f4f038bf640\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/UnlockProgress.js\":\"ef1118c418fad610\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/WorkspaceKeyGate.js\":\"e3c8fe8682758da3\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/WorkspaceSettingsDialog.js\":\"5398ba11ac2f9a52\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/WorkspaceSwitcher.js\":\"1f45b552c4cd40e7\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/WorkspaceSyncGate.js\":\"048484c944d6d902\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/ConversionFlow.js\":\"afe9633afb196285\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/ConversionFlowHost.js\":\"8f46d2ab30c4a597\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/EncryptionSection.js\":\"68ffd04cd9b8ce29\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/attachmentPrompts.js\":\"2f83335624c3d74c\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/bundleFolderPrompts.js\":\"64598ef8a4f4a4ac\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/conversionFlowDeps.js\":\"bd60b4521d51c403\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/conversionFlowStore.js\":\"e1f5110748fbad85\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/flowUi.js\":\"430746f09f2afd6e\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/conversion/useConversionRun.js\":\"ea011ac7e8d8cf3e\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/keyUi.js\":\"a5e0c49e67e41c98\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/useCloseOnKeyLoss.js\":\"ef1022fd34979793\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/useCloseOnServerE2ee.js\":\"aafb9d65345d6693\",\"/knowledge-medium/pr-preview/pr-1986/src/components/workspace/workspaceUnlocked.js\":\"03cfe3eca365fb03\",\"/knowledge-medium/pr-preview/pr-1986/src/context/backgroundSubtree.js\":\"1f8b39f7e6c8a5c2\",\"/knowledge-medium/pr-preview/pr-1986/src/context/block.js\":\"fcca4a8ac8ad5b0a\",\"/knowledge-medium/pr-preview/pr-1986/src/context/layoutWsContext.js\":\"93ac6f7872324d41\",\"/knowledge-medium/pr-preview/pr-1986/src/context/propertyDisplay.js\":\"556126d6769f2180\",\"/knowledge-medium/pr-preview/pr-1986/src/context/repo.js\":\"5b0ac7d6b222d432\",\"/knowledge-medium/pr-preview/pr-1986/src/data/aliasClaim.js\":\"8c8f1e9f1a307fde\",\"/knowledge-medium/pr-preview/pr-1986/src/data/aliasSeatNamespace.js\":\"dd55104cb68d8d3f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/blockData.js\":\"fada5286c176b060\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/blockType.js\":\"b851a782b6173bc5\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/changeScope.js\":\"5093a8be5ec905f1\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/codecs.js\":\"d6350fd7a4a5b084\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/derivedData.js\":\"24824865f64c58a3\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/errors.js\":\"aded2792f77ce24b\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/events.js\":\"9659a6ab5c9ced8f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/handle.js\":\"c37b83d2559e9d31\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/index.js\":\"7c756610a48a6c8d\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/mutator.js\":\"9dd590fb4c96a912\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/processor.js\":\"65583b99be7267fd\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/propertySchema.js\":\"87755cba8cb44fa6\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/query.js\":\"96079b21c6897edd\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/sameTxProcessor.js\":\"257f9d5dad60136a\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/schema.js\":\"c37b83d2559e9d31\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/tx.js\":\"c37b83d2559e9d31\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/typedBlockQuery.js\":\"67fbabc88643f704\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/user.js\":\"9b42720a5653a90c\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/valuePresetCore.js\":\"2b1b7f618cf240cb\",\"/knowledge-medium/pr-preview/pr-1986/src/data/api/valuePresets.js\":\"fb53fe1ef65553da\",\"/knowledge-medium/pr-preview/pr-1986/src/data/attachmentCleanerIOVerb.js\":\"6274bf6cdd7d3602\",\"/knowledge-medium/pr-preview/pr-1986/src/data/block.js\":\"f63c8977ef908614\",\"/knowledge-medium/pr-preview/pr-1986/src/data/blockCache.js\":\"219952893173c2aa\",\"/knowledge-medium/pr-preview/pr-1986/src/data/blockId.js\":\"9893a8cf965db30f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/blockLiveness.js\":\"6ec39d0bef940827\",\"/knowledge-medium/pr-preview/pr-1986/src/data/blockMerge.js\":\"8c04b57fb88bb962\",\"/knowledge-medium/pr-preview/pr-1986/src/data/blockSchema.js\":\"697ffb405ec02243\",\"/knowledge-medium/pr-preview/pr-1986/src/data/blockTypeLookup.js\":\"098d4ea7ceadae6b\",\"/knowledge-medium/pr-preview/pr-1986/src/data/blockTypes.js\":\"166d91d80f67b90f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/childrenView.js\":\"0bbb0738750de2c6\",\"/knowledge-medium/pr-preview/pr-1986/src/data/clientContext.js\":\"9b633f9ad2e1fcd3\",\"/knowledge-medium/pr-preview/pr-1986/src/data/dbFileSiblings.js\":\"cdbd44d0f4cbc1d3\",\"/knowledge-medium/pr-preview/pr-1986/src/data/definitionSeeds.js\":\"c0bf3ac024a6beb5\",\"/knowledge-medium/pr-preview/pr-1986/src/data/derivedIds.js\":\"515aa89e3f45762a\",\"/knowledge-medium/pr-preview/pr-1986/src/data/drawnSubtree.js\":\"8133eab4d5342ce5\",\"/knowledge-medium/pr-preview/pr-1986/src/data/facetBridge.js\":\"d3a1b4c06cf6b7fe\",\"/knowledge-medium/pr-preview/pr-1986/src/data/facets.js\":\"dfe3c219fa6e01ac\",\"/knowledge-medium/pr-preview/pr-1986/src/data/globalState.js\":\"bdfbf5204f9faace\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/aliasClaimRederiveProcessor.js\":\"2560b052eb2fcb9f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/ancestorBatch.js\":\"4bf21bc539413e5f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/blockTypeTypeifyProcessor.js\":\"ae173bc89bbedbad\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/clientSchema.js\":\"7b71a5edb3535d66\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/commitPipeline.js\":\"3005b42177251900\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/devAssertions.js\":\"aa902e0be24c17a7\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/firstSync.js\":\"4ecd76d99e49c481\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/freshInitialLoad.js\":\"49de7cd20778dbe4\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/graphBackfillClaim.js\":\"207ed664812a2618\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/handleStore.js\":\"aa0f832facdcc4fa\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/idleMarkerJobs.js\":\"481b0b0914f5ca27\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/initialDownload.js\":\"a4a4ebd28c5e99a0\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/initializeClientDatabase.js\":\"06b56d118caa8c96\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/jsonCanonical.js\":\"8831dcb4e882f56e\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/kernelInvalidation.js\":\"1dfa125c8cd495ee\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/kernelProcessors.js\":\"40363134ea33de35\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/kernelQueries.js\":\"caf0658d3042a78f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/mergeTypeMembershipProcessor.js\":\"73197e731e06283c\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/normalizeReferencesProcessor.js\":\"061807af228c8fa2\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/poolInstrumentation.js\":\"351ee6a99158af7d\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/processorRunner.js\":\"d8fbb0b00ed449b1\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/propertyCellBackfill.js\":\"01d73ac14252d4a6\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/propertyChildMint.js\":\"9e574e22b0cdff5d\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/propertyChildrenProcessor.js\":\"75758b326a9ebfed\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/propertyDefinitionChangeProcessor.js\":\"373b0ea81b4727ef\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/propertyDefinitionSynthesis.js\":\"fcdb587ef424c99e\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/propertyKeyScan.js\":\"93a05f3b287c81b7\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/propertySchemaResolution.js\":\"8dbd960358bf3698\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/propertyValueEdits.js\":\"4d2d903d9ddade71\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/raiseProtocol.js\":\"8880fa190102bc6d\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/readBatch.js\":\"88549005e414a41f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/readerCatchUp.js\":\"de07c880dabb8d50\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/refProjection.js\":\"11492f91931e4c8b\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/referenceTargetLookups.js\":\"14b8c0ee288ef07b\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/referenceTargetProcessor.js\":\"d8bebd22653e46a2\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/replayMerge.js\":\"42373bbc5d82ac0f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/sqlBinds.js\":\"f800f621f73f5cc5\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"cd396abd400d28e7\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/syncObserver/arrivalProcessors.js\":\"76db906ae84db713\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/syncObserver/invalidate.js\":\"12fed3be8588c305\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/syncObserver/materialize.js\":\"a827bcac48ee63e3\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/syncObserver/observer.js\":\"999824ce7b0a0cfc\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/syncObserver/reconcile.js\":\"05d1d6253d9dd275\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/timingMetrics.js\":\"e6a34b67d3442844\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/treeQueries.js\":\"33d23f1b58d97801\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/txEngine.js\":\"2af5e091b390b547\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/txSnapshots.js\":\"d84b986b34218f33\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/typedBlockQuery.js\":\"1275c5f7224ca3b3\",\"/knowledge-medium/pr-preview/pr-1986/src/data/internals/undoManager.js\":\"4c1354a4764da13c\",\"/knowledge-medium/pr-preview/pr-1986/src/data/invalidation.js\":\"e4ed0353f0e4660d\",\"/knowledge-medium/pr-preview/pr-1986/src/data/kernelDataExtension.js\":\"f159aff790fdf689\",\"/knowledge-medium/pr-preview/pr-1986/src/data/kernelPage.js\":\"c58dece82f7b9709\",\"/knowledge-medium/pr-preview/pr-1986/src/data/kernelValuePresetCores.js\":\"be2e371a2cf1fa8f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/localDbCorruptionSignal.js\":\"bd828226f720218c\",\"/knowledge-medium/pr-preview/pr-1986/src/data/localDbStorage.js\":\"3e62032485a0d092\",\"/knowledge-medium/pr-preview/pr-1986/src/data/localDbVfs.js\":\"bff5251a3e29c16f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/localSchema.js\":\"30e4417a9acd92f4\",\"/knowledge-medium/pr-preview/pr-1986/src/data/maintenance.js\":\"68bc9105fd68152c\",\"/knowledge-medium/pr-preview/pr-1986/src/data/mergeProperties.js\":\"addfb760d0d4f3a2\",\"/knowledge-medium/pr-preview/pr-1986/src/data/metricsConsoleHook.js\":\"23e570b4a299e78b\",\"/knowledge-medium/pr-preview/pr-1986/src/data/migrationsPage.js\":\"d2a7b7e5be6227e1\",\"/knowledge-medium/pr-preview/pr-1986/src/data/mutators.js\":\"f81085dcf7dfa448\",\"/knowledge-medium/pr-preview/pr-1986/src/data/orderKey.js\":\"ad26d4353eb14e75\",\"/knowledge-medium/pr-preview/pr-1986/src/data/orderKeyPlacement.js\":\"82462814a0ac4f9f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/outlineSurface.js\":\"e819fae8b99de58c\",\"/knowledge-medium/pr-preview/pr-1986/src/data/pendingEditorContent.js\":\"7e1e6389347355ec\",\"/knowledge-medium/pr-preview/pr-1986/src/data/pendingUploadsSql.js\":\"9e69aeb532be030f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/pluginStateExtensions.js\":\"ba48d16d6a955271\",\"/knowledge-medium/pr-preview/pr-1986/src/data/powerSyncLogger.js\":\"23e5732fc800112e\",\"/knowledge-medium/pr-preview/pr-1986/src/data/projectorRuntime.js\":\"028460b86c173b1a\",\"/knowledge-medium/pr-preview/pr-1986/src/data/properties.js\":\"57fca297317da8fe\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertiesPage.js\":\"6108404186bceae3\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertyChildren.js\":\"8c1df04b8f63f8b7\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertyDefinitionFanout.js\":\"237f465e2b4008d2\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertyDefinitionMetadata.js\":\"28f2b523153c0c31\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertyDefinitionRegistry.js\":\"a0f2c413b25b3ae9\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertyDisplayMode.js\":\"818fd441b312a0a7\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertyRowCreation.js\":\"234f0255d96176cd\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertySchemaCreation.js\":\"146a42f1409cd598\",\"/knowledge-medium/pr-preview/pr-1986/src/data/propertySeeds.js\":\"d4301e35be712ecb\",\"/knowledge-medium/pr-preview/pr-1986/src/data/recentsPage.js\":\"fee59c7ef0be768c\",\"/knowledge-medium/pr-preview/pr-1986/src/data/refTargetComparableProperty.js\":\"70b300f0a5d8a22a\",\"/knowledge-medium/pr-preview/pr-1986/src/data/referenceBlock.js\":\"7caafbd6cb32db1e\",\"/knowledge-medium/pr-preview/pr-1986/src/data/rejectedUploads.js\":\"902b266a31674434\",\"/knowledge-medium/pr-preview/pr-1986/src/data/releasePowerSyncConnection.js\":\"7a68b31f13d08369\",\"/knowledge-medium/pr-preview/pr-1986/src/data/repo.js\":\"c20406c48a7ec3a1\",\"/knowledge-medium/pr-preview/pr-1986/src/data/repoProvider.js\":\"d9d38e0d099ce724\",\"/knowledge-medium/pr-preview/pr-1986/src/data/rowProperty.js\":\"07b707dca6a3cc4b\",\"/knowledge-medium/pr-preview/pr-1986/src/data/searchFilter.js\":\"0fe6b7f9c4af78e0\",\"/knowledge-medium/pr-preview/pr-1986/src/data/seedIdentityLedger.js\":\"b1dcac88ab703975\",\"/knowledge-medium/pr-preview/pr-1986/src/data/stateBlocks.js\":\"43be24a37326c48c\",\"/knowledge-medium/pr-preview/pr-1986/src/data/structuralEditPolicy.js\":\"6b68b0d8a7b26fae\",\"/knowledge-medium/pr-preview/pr-1986/src/data/structuralInsert.js\":\"7027a47272f97c2d\",\"/knowledge-medium/pr-preview/pr-1986/src/data/subtreeDelete.js\":\"f5488a61d177fa9f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/syncStreamLock.js\":\"e99c49bb40ab10e8\",\"/knowledge-medium/pr-preview/pr-1986/src/data/syncedTableSqlRecognizer.js\":\"1a1abdd23bab0cc3\",\"/knowledge-medium/pr-preview/pr-1986/src/data/syncedTableWriteGuard.js\":\"0885f37f916b0cb1\",\"/knowledge-medium/pr-preview/pr-1986/src/data/targets.js\":\"2dbe99635daaaeaf\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typeColors.js\":\"0658e0584f2370e6\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typeDefinitionMetadata.js\":\"92a68f725d7b3295\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typeDefinitionRegistry.js\":\"8affb67cd5bc6853\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typeExtraction.js\":\"e8896d45f55bc648\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typeInitialValues.js\":\"20158b87299e1e27\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typePropertyGroups.js\":\"416140b4abf1bfb5\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typeSeeds.js\":\"b2abe198bdb090fa\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typeTagger.js\":\"61d4faa0fb53e71f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typedRecords.js\":\"d87930ff53be87c0\",\"/knowledge-medium/pr-preview/pr-1986/src/data/typesPage.js\":\"ca8c8d55afee6271\",\"/knowledge-medium/pr-preview/pr-1986/src/data/userPrefs.js\":\"54ff65fa9007b1f8\",\"/knowledge-medium/pr-preview/pr-1986/src/data/userSchemasService.js\":\"81a5f6c5c21ff72b\",\"/knowledge-medium/pr-preview/pr-1986/src/data/userTypesService.js\":\"887dcddb3eb6cd2f\",\"/knowledge-medium/pr-preview/pr-1986/src/data/valuePresetRegistry.js\":\"574fe582ba4306be\",\"/knowledge-medium/pr-preview/pr-1986/src/data/visibleChildren.js\":\"0416a0cfa867d9e4\",\"/knowledge-medium/pr-preview/pr-1986/src/data/workspaceConversion.js\":\"0d20bc87e8fc7754\",\"/knowledge-medium/pr-preview/pr-1986/src/data/workspaceFirstSync.js\":\"8b01feef04138058\",\"/knowledge-medium/pr-preview/pr-1986/src/data/workspaceIdNamespace.js\":\"08933eb6e372e166\",\"/knowledge-medium/pr-preview/pr-1986/src/data/workspaceSchema.js\":\"a64d744012dcbff8\",\"/knowledge-medium/pr-preview/pr-1986/src/data/workspaces.js\":\"bdcafa51b72d276d\",\"/knowledge-medium/pr-preview/pr-1986/src/data/writeAheadLog.js\":\"a8e6cded3e978718\",\"/knowledge-medium/pr-preview/pr-1986/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/BlockPasteShellDecorator.js\":\"8c86a6f5b6512359\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/atTrigger.js\":\"e1f423332055f0ec\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/autocomplete.js\":\"5cfb14356f46ee39\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/codeMirrorExtensions.js\":\"0f9ec8813d88db57\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/contentFlush.js\":\"75f756a614559bc2\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/defaultInteractions.js\":\"5ba404078136e63c\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/editSettleSignal.js\":\"7cd482a39f00d1ff\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/insertImage.js\":\"ae7838db85cf86bf\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/referenceCompletionRange.js\":\"a73ceef0db3c7eae\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/referenceTargetTypes.js\":\"ac7a7d9f4330df97\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/syntaxContext.js\":\"33eccc7abeb9d35d\",\"/knowledge-medium/pr-preview/pr-1986/src/editor/triggerMatch.js\":\"a46fb5b30053078e\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/AppRuntimeProvider.js\":\"b3d5b97862e5e82f\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/BlockFocusShellDecorator.js\":\"1f17ec8b99cffdc5\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/ExtensionRenderBoundary.js\":\"39597ef7f313c03f\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/PanelContentRecovery.js\":\"f8b4a8c1704f3ea7\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/apiCatalog.js\":\"a97c57eb85839583\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/appRuntimeController.js\":\"1e7663b7781d9ffb\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/approveExtensionHere.js\":\"b02d0102181a02a1\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/armedCutAppMount.js\":\"a7e163b2c4258009\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/batchableKeyedStore.js\":\"990f8fe452eaca06\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/blockInteraction.js\":\"78ae4659064f39bb\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/blockSelectionAction.js\":\"f284a15b70d7fcd3\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/buildApprovalRecord.js\":\"67b4a770492da60e\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/compileExtensionModule.js\":\"c18de26c446930f6\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/compiledModuleCache.js\":\"87d2df6b390fe632\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/confirmExtensionApproval.js\":\"d3f597fb06c5e84f\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/continuousGestures.js\":\"e2c7a39ba634893a\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/core.js\":\"52cd45f87dfd3bda\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/defaultRenderers.js\":\"bb3ef93461c40283\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/definitionFanoutAppMount.js\":\"89edacac03c5fd4d\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/dialogAppMount.js\":\"7c477402079b5fe0\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/dynamicExtensionSeeds.js\":\"30354ce057c07c65\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/dynamicExtensions.js\":\"48336a60fe91e7e1\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/exampleExtensions.js\":\"d9039fdca45bfae7\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/extensionApprovalStatus.js\":\"803832cfc5e006cd\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/extensionImportPolicy.js\":\"414277157449be6f\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/extensionLoadErrorToast.js\":\"132e7f4d89b794e0\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/extensionLoadErrors.js\":\"c75b8e71b2142bc4\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/extensionLookup.js\":\"2dbfc13201a7de18\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/extensionToggles.js\":\"090c463c1002ee0c\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/extensionUtilitiesCss.js\":\"4961f71d65751d32\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/kernelPageDeletionGuard.js\":\"f784f8f8a30c4231\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/liveRuntime.js\":\"d0c7a72db04b3e25\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/normalizeExtensionSource.js\":\"4c73f5bea598cada\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/openExtensionsSettings.js\":\"2347379dd2c8ba0e\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/overridesCache.js\":\"fe5189f106bf1f79\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/pluginIds.js\":\"1800021147a11b44\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/processorRejectionToast.js\":\"1ba23b0afc797ec0\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/runtimeActions.js\":\"04fef6b6622c1ac1\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/runtimeContext.js\":\"dff0555abdb95f37\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/staticAppExtensions.js\":\"4aab9c91d92d24b3\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/staticDataExtensions.js\":\"da0ca5bd311e83eb\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/toastAppMount.js\":\"f8a67ca0593f9c89\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/transpileExtension.js\":\"2aead43f91e8689f\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/useOverrides.js\":\"3d4d30207a510159\",\"/knowledge-medium/pr-preview/pr-1986/src/extensions/useShortcutSurfaceActivations.js\":\"368bd258b56297be\",\"/knowledge-medium/pr-preview/pr-1986/src/facets/discoverToggleTree.js\":\"0880e1cea69ed725\",\"/knowledge-medium/pr-preview/pr-1986/src/facets/facet.js\":\"59de9f331a129785\",\"/knowledge-medium/pr-preview/pr-1986/src/facets/resolveAppRuntime.js\":\"bf772d56470e94fb\",\"/knowledge-medium/pr-preview/pr-1986/src/facets/runtimeEvents.js\":\"176f334d31cfed72\",\"/knowledge-medium/pr-preview/pr-1986/src/facets/togglable.js\":\"bb0f9f24ead303fe\",\"/knowledge-medium/pr-preview/pr-1986/src/facets/variantFacet.js\":\"5da802bf58c3f63d\",\"/knowledge-medium/pr-preview/pr-1986/src/facets/verbFacet.js\":\"18801b6632122b41\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/block.js\":\"dafa12390b447f4a\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/focusedChild.js\":\"c519e34ba09e15a0\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/propertySchemas.js\":\"ce5393cbfa0f1c52\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/typeRegistry.js\":\"0e536c3be4c88d41\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useAncestorCrumbs.js\":\"818e1a774a7b413c\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useAutocompleteListbox.js\":\"22477a3b7cb9409a\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useDebouncedSearch.js\":\"38bc6c30e5719919\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useDebouncedValue.js\":\"acfc104aa21c5b52\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useFacetValue.js\":\"c1bf5c67b661dc82\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useIsFocalRender.js\":\"8f8a8e72890642b3\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useIsReadOnly.js\":\"db6039a54c56ed94\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useMaterializeBacklog.js\":\"7fda2ce87759d182\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useMinuteClock.js\":\"a77e8c25150bc507\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/usePanelLayoutProjection.js\":\"0d1e3805e4742e19\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/usePendingInvitations.js\":\"46860dd1b13dd8f3\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useRendererRegistry.js\":\"0cfac119b4e912e9\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useRetainedFieldRows.js\":\"2b119a2bbd041225\",\"/knowledge-medium/pr-preview/pr-1986/src/hooks/useWorkspaces.js\":\"3d277458e49b64f7\",\"/knowledge-medium/pr-preview/pr-1986/src/lib/utils.js\":\"f9619dd34b9280ef\",\"/knowledge-medium/pr-preview/pr-1986/src/main.js\":\"8bd744d18e13d92d\",\"/knowledge-medium/pr-preview/pr-1986/src/markdown/MarkdownImage.js\":\"857274612aee3975\",\"/knowledge-medium/pr-preview/pr-1986/src/markdown/blockSeparators.js\":\"4b1b58673fbccd41\",\"/knowledge-medium/pr-preview/pr-1986/src/markdown/context.js\":\"ed529220be27eb66\",\"/knowledge-medium/pr-preview/pr-1986/src/markdown/defaultMarkdownExtension.js\":\"4baf5ab7dae56521\",\"/knowledge-medium/pr-preview/pr-1986/src/markdown/extensions.js\":\"74969214cbb97541\",\"/knowledge-medium/pr-preview/pr-1986/src/markdown/renderMarkdownHtml.js\":\"19827c96870b0538\",\"/knowledge-medium/pr-preview/pr-1986/src/minimal-editor.js\":\"778fa39c9ba0d911\",\"/knowledge-medium/pr-preview/pr-1986/src/paste/armedCut.js\":\"e4cef974b4d03d87\",\"/knowledge-medium/pr-preview/pr-1986/src/paste/captureMediaVerb.js\":\"a8d474b2a1135b4a\",\"/knowledge-medium/pr-preview/pr-1986/src/paste/clipboard.js\":\"b0d6cd3f12e40e41\",\"/knowledge-medium/pr-preview/pr-1986/src/paste/decision.js\":\"efd5a27d13469201\",\"/knowledge-medium/pr-preview/pr-1986/src/paste/operations.js\":\"780814259d970de1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/account-header/AccountHeaderItem.js\":\"8cba790e25ec0fb6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/account-header/index.js\":\"b3d67dd66a25abe9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f4ea8bc1de39ce8b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/askAgent.js\":\"713fb61e5806903a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/askedStore.js\":\"3cc0341df1d3e560\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"76d8ef823a64896e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/chipState.js\":\"ea02a3f84e975216\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/dataExtension.js\":\"458db9d441bf006b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/index.js\":\"bc17ed498d0d9d02\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"8dac6a429a83340b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a20b8ac336bb1349\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-dispatch-companion/schema.js\":\"2d29340a5560d06b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/AgentTokensDialog.js\":\"3c90219cdd6ad872\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/BridgePairingDialog.js\":\"76b60d142afbedb8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/addMedia.js\":\"848aa63e7abb9cca\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/backlinks.js\":\"c5b83eacae37678f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/block.js\":\"436164f39e2b56ee\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/context.js\":\"7810a3e558681b63\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/displayIds.js\":\"7671d66a2e14a8bf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/index.js\":\"b48aa00e84ac8775\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/outline.js\":\"0340c5797f48dac1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/properties.js\":\"c0ea3d7b9ce2ccba\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/refs.js\":\"b98fbf0a2584fbbf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"e5eb055b8a4dacad\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/search.js\":\"a797bd0ecbab8da1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/shared.js\":\"1c4184f1fea08e37\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"29ff8ae807156364\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentViews/text.js\":\"327dbc7aa2ecae4f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/agentWrites.js\":\"0d877305a6e1d20b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/authoringCatalog.js\":\"866eac9c1f0b11c1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/blockRefTargets.js\":\"222408413edf846b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/bridge.js\":\"da6273bc1eac220c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/bridgeLoop.js\":\"f898b06f340bd0bd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/changeHistory.js\":\"09ebae4caf112ebd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/commands.js\":\"e2463432d1ae334c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/commentsCommands.js\":\"275742a393ff9f41\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/dataExtension.js\":\"af1c947ab797904b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/dataModelGuide.js\":\"ccb478e3496faac4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/dayPropertyInputs.js\":\"280b2afe0f9c92af\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/describeRuntime.js\":\"4d3376832646ba54\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/extensionLint.js\":\"51c04d0264392e19\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/grainAudit.js\":\"194342aaebf248d5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/healthCommand.js\":\"606f1545a343f4bf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/index.js\":\"5dfe0b54d6a8e870\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/presetIdentity.js\":\"3f9673cd6af4483a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"012e665a4eb24a51\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/readMedia.js\":\"e6e34936142e59a9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/schema.js\":\"c4f44c524ed6811c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/serialization.js\":\"fd26798c0123bf16\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/targets.js\":\"21d58a99950e7173\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/tokens.js\":\"5e47f6e8ef63c196\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/watchEvents.js\":\"fc4859cd665a9552\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/workspaceGuard.js\":\"dacb9f93cb8d40a4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/agent-runtime/writeCommands.js\":\"99ba6bd05b8678ed\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/AliasCollisionToast.js\":\"3458f6fea08d9754\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/DuplicateNameBanner.js\":\"deba0d04f5650f53\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/collisionMerge.js\":\"ac025308b0ce21e2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/dataExtension.js\":\"f5c67c80673c4c8d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/index.js\":\"2017e8b82af702f3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/mergeCollisionAction.js\":\"93668d17a56da06f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/pageStyling.js\":\"f873979086cb2823\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/rejectionToast.js\":\"7f5c4e40818d8f90\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/alias/syncProcessor.js\":\"dc4172daf9ffd4ca\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/actions.js\":\"20907f2c79168006\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/addComment.js\":\"9cdcd3913c998536\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/anchor.js\":\"908f24d6caaf4fcb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/anchorState.js\":\"60d65aa398375ea8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/commentCard.js\":\"f81a8322a12917f9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/commentLinks.js\":\"771c533f20820e9f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/commentMoveActions.js\":\"871201c279b1025c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/commentTargetPicker.js\":\"eafd77ab68496d24\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/confirmThreadDeletion.js\":\"767bb0c677ed809d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/container.js\":\"fc80944ca063d10e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/dataExtension.js\":\"804b0962de807948\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/deleteComment.js\":\"acfcbe7e40b01a17\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/highlights.js\":\"d989ec181538243b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/index.js\":\"e6d133880e689a3e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/linkedCommentsPill.js\":\"03ee7755ec4729e0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/margin.js\":\"ab944cbd7ac89071\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/marginAnchorLinks.js\":\"4546fe76fade74db\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/marginSchema.js\":\"941de7b73ee925df\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/newComment.js\":\"2a08a5793413f2d2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/placement.js\":\"b3c6a7b0c35a5ece\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/queries.js\":\"b443219b2a714235\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/quotePosition.js\":\"704760cbc05e51ed\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/quotedIn.js\":\"6f3286efb84b7253\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/quotedRange.js\":\"793d9c6e8840d3d0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/rangeRefs.js\":\"c7a5c081003eb24d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/readHighlights.js\":\"285c5c6440feecd2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/readSelection.js\":\"8ad664203ede5f32\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/readSelectionUi.js\":\"5b072177cd162d86\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/reanchor.js\":\"35fef7671fcbebbc\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/schema.js\":\"34f0ffd077e2a415\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/scope.js\":\"f17d956bd468972f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/scopeThreads.js\":\"e0af47e28f1d0fde\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/splitRetarget.js\":\"9503ffc7df92fc42\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/suggestionCard.js\":\"dda5b77e7f7b5e1b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/suggestions.js\":\"229684125b84d211\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/summaries.js\":\"9888baeaed8814d1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/summaryBatch.js\":\"0012c3240326553e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/surface.js\":\"4ad83a7fc337634a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/threadNavigation.js\":\"4f3f61e624ae0748\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/threads.js\":\"5ca586b419bc9a9c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/ui.js\":\"2b339664358ca773\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/annotations/uiStore.js\":\"4ef20ff5fb9d20fd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/app-intents/appIntents.js\":\"5f341db324eaa476\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/app-intents/confirmSharedContent.js\":\"d4400715a28cf1c2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/app-intents/index.js\":\"877f609aa26de8b6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/app-update-prompt/index.js\":\"bf62b98529be8ca8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/app-update-prompt/status.js\":\"ba09ab047365fe90\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"c0b422d476cc8c11\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/MediaBlockRenderer.js\":\"1199f7e555b68e0e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/MediaDownLaneReplicator.js\":\"862d72faea5990d5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/MediaUploadReconciler.js\":\"49eeb115931a0830\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/assetDownLane.js\":\"a02f118a236f33ac\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/assetResolver.js\":\"d28bcad4128716a8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/assetUpload.js\":\"b47bc90ec5d6df1a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/attachmentCleanerIO.js\":\"4aa00fa73406b5d6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/audit/supabaseAuditIO.js\":\"4fbf3e9f0e86f6c4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/blobStore.js\":\"66ed057cafdc223d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/browserMedia.js\":\"415f3852bc7dfad0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/byteStore.js\":\"3214e25c6442b5b0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/cleanerIO.js\":\"d1a38e2e1e7fb302\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/cleanupAttachments.js\":\"b66b1a595bf60248\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/dataExtension.js\":\"2863ad0a4bc3ac08\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/downLane.js\":\"fecfbbb180021c87\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/index.js\":\"f4157e71d0aef850\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/insertImageContribution.js\":\"655afd380c0f17f8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/laneArming.js\":\"2d24be06da8c0d06\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/laneLock.js\":\"56a073e6a9ad6a1e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/mediaBlock.js\":\"ae642a184e0ee155\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/mediaCapture.js\":\"60f504d6ff123c98\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/mediaLanes.js\":\"35aec7e284697b29\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/mediaViewers.js\":\"37c028cdcb87ce19\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/mediaViewersFacet.js\":\"c1bb2a5535f3d4c6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/pasteCapture.js\":\"f7c3299bb6b2af0b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/resolver.js\":\"d0ec3951818b461d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/retryUploadsAction.js\":\"bb6a002e5f9bad84\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/storagePaths.js\":\"819b9a2d89774ef0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/uploadDrain.js\":\"dd7e86b9abb142f3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/uploadLaneStatus.js\":\"4661be90bdb4fedd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/uploadReconcile.js\":\"0fba15cbd2976da6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/uploadRecovery.js\":\"ca0372526e978096\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/uploadStore.js\":\"bc23a7b2c8b6e572\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/attachments/useAssetObjectUrl.js\":\"8087de7dede1e47f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"72bbdcd0ffa12f02\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2b9f96f867a157b2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks-view/facet.js\":\"f9e4b34dea8c6c56\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks-view/index.js\":\"52fcf0ac67fba872\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks-view/prop.js\":\"4ca9c2440af88dd8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/BacklinkFilters.js\":\"e6eedf4baa43d84c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"e626a4545d56658f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/BlockEntry.js\":\"6791a7d0c5709dd9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/LinkedReferences.js\":\"8281e13f3a9cc29a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"736c611728811e77\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/dailyNoteDefaults.js\":\"1c87af0105bf563e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/dataExtension.js\":\"bf382d899b93fabc\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/edgeExclusions.js\":\"8cf2c3f457d91a1d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/filterProperty.js\":\"d43443f79dc7671e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/index.js\":\"6e02f7ee3fe7c23d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"838cc2adf0902f29\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/inline-counts/applies.js\":\"0a9179e9dc4b6fce\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/inline-counts/countQuery.js\":\"6f97e6e79177f043\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/inline-counts/expansionStore.js\":\"f1154111ce36d271\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/inline-counts/index.js\":\"9a2277900ca58497\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"b580bfc0b97b5965\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/presentationInvalidation.js\":\"d57e754e297c46ba\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/propertyEditorOverride.js\":\"f0cc7fa470d6123c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/propertyFilter.js\":\"873379b8b2b4d79a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/query.js\":\"9edad53a8bc5960a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/resolveFilter.js\":\"449211b2e7617289\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/sourceBatch.js\":\"7a3175a138ce429f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/sources.js\":\"c94eb68a81feb0e1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/useBacklinks.js\":\"3bf2ebb252ecdc45\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e0e894abef90447a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/birthday/BirthdayCelebration.js\":\"ad68fc275bb75625\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/birthday/BirthdayOverlay.js\":\"8626abb0f3539e77\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/birthday/gate.js\":\"cfa3d8919993ab26\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/birthday/index.js\":\"9a9aba4c581e323b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/birthday/wolfTheme.js\":\"b069bb082aeea650\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-drag/BlockDragLayer.js\":\"bb0410e4fb53826f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-drag/dragController.js\":\"284fa92c6ee576d8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-drag/dropTarget.js\":\"e183baa27a50ff1b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-drag/index.js\":\"613453e7208c4bdd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-drag/projection.js\":\"75ec539286ad9193\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-info/BlockMetaCard.js\":\"fc96d7f45095f2df\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-info/index.js\":\"e47a8dd7605af387\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/AddTagDialog.js\":\"65cded67b86376b5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"75e922424a2ebe42\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/TagNameIssueHint.js\":\"31c5d68f5552dcee\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/addTagAction.js\":\"4d24eff0a6fe807c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/appendTag.js\":\"4bd44fbcc64c5530\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/config.js\":\"373efd757eb49681\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/dataExtension.js\":\"1be86d4dc43b651d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/index.js\":\"f31ffc44f238fdb9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/block-tagging/propertyEditorOverride.js\":\"1e2ff0d3b3e4977f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/breadcrumbs/BreadcrumbList.js\":\"cf4216c97adeb1fc\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b4a1436775b4659c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/breadcrumbs/Breadcrumbs.js\":\"99c679f157051460\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a4b9fe5ec131d0dd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"048912b9727fc93d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/breadcrumbs/index.js\":\"4b3207cde145d99c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"3549c4c42185ab21\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/CharacterCountItem.js\":\"528ceb0a80bfddaf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a8e58020c9664772\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/actions.js\":\"67eaba20ee6246d7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/blockType.js\":\"a9e78e4ffaec7f41\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/charCount.js\":\"7c642f36c15a9610\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/dataExtension.js\":\"c3ad44ddf2891c6b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/index.js\":\"0da6f8d7473432a4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/profiles.js\":\"59f9b46d2083a309\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/properties.js\":\"0164e74108d9e731\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/subtree.js\":\"c6941867df11acdd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/character-counter/textCounts.js\":\"5b75ae02f81e9337\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/colemak-keybindings/index.js\":\"092ebc4fcecbe5ca\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/command-palette/CommandPalette.js\":\"a3467c337a20e26a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/command-palette/HeaderItem.js\":\"686d4ed1e1b5d27f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/command-palette/context.js\":\"c7e333d235a4bf46\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/command-palette/index.js\":\"68e4b0366913f009\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/command-palette/selection.js\":\"ac1d96d9b2a2f0cf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/command-palette/toggleStore.js\":\"3a088f4e9f0afa22\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/command-palette/useCommandPaletteActions.js\":\"c8cf874cbf6ac42e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/ContributorBadges.js\":\"d9412f98f5ac3710\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/ProfilePicture.js\":\"b8e5b500680366bb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/author.js\":\"b94403b9cc172fe2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/codeMirrorExtensions.js\":\"1b5b9f89821ffc0e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/dataExtension.js\":\"e35c78c739468ce7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/index.js\":\"11c9df49ec942101\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/mentionAutocomplete.js\":\"b8fed027c32182fd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/processor.js\":\"c2fe3b659d5a0afe\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/profiles.js\":\"5e85baba32ffefe3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/queries.js\":\"f7a0e3bf1e8d8cd4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/schema.js\":\"dcacb536cef1c4b1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/contributors/useCommentAuthor.js\":\"5ce5543115d69d62\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e727e40027203288\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/cursor-follows-scroll/followOrigin.js\":\"12e54efab5de2dbf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/cursor-follows-scroll/index.js\":\"b67efe79af957be3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"826bd60139df7565\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c3e04d2e9403000f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/CalendarGrid.js\":\"d7f8158cb96fbbab\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/DailyNotePicker.js\":\"2f4457da91746a98\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"1b6320ba1048cc59\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/DateNavDecorator.js\":\"930b5a2c2b8fc7bb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/DateScrubOverlay.js\":\"53715a7b5117cff4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/DayPropertyControl.js\":\"7b43419238cdb05c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/DayValueReferenceControl.js\":\"e423953c6577dbfd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/HeaderItem.js\":\"329f9c9569da62b3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/ReschedulePicker.js\":\"ddceb43438e0dffb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/SpreadDatesDialog.js\":\"01c907ef4e7489d3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/actions.js\":\"4124916d38be77d0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/blockDateAdapter.js\":\"ac643ca18a9eea9e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/calendar.js\":\"37d12faef7fd4aa8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dailyNotes.js\":\"0784759dea1854b0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dataExtension.js\":\"80792b468fef21c6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dateScrubActions.js\":\"ffbaecb5019fa95b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dateScrubGesture.js\":\"c0b6dbdd09ac0117\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dateScrubGestureActions.js\":\"bfb7062d466c91d1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dateScrubRecognizer.js\":\"19303d386c5775f6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dayProperty.js\":\"77eb3b68aeb820d3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"6c42180bbc8b9280\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/deletionGuard.js\":\"4dd76c9c2b4f97f4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/dueQuery.js\":\"2fa3f073a8d9bba9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/index.js\":\"bde81cc9ed871b85\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/landing.js\":\"685a32f12ac7ace5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/localSchema.js\":\"2c380006910d0414\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/referenceDateAdapter.js\":\"42ff1532026dc230\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/rescheduleAction.js\":\"5d0f44e42ba0f0c3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/schema.js\":\"af467d2ab5669ad2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/spreadBlockDates.js\":\"5e84573d0ed3ae99\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/spreadDatesAction.js\":\"f4a8c6695abb8911\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/today.js\":\"d6248bd4b2a53035\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"cc9e71fe186dcc92\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"898e885b073a09d3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/audit.js\":\"1a1d16472d67f967\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/auditAction.js\":\"9a14614ab56d6d6d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/auditRanges.js\":\"d76eb4623ad3c231\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/diagnosticsSource.js\":\"e319c00142b5a3c6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/divergenceScan.js\":\"4a04679e10e6ec3b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/index.js\":\"a2367395d7fe5749\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/propertyChildrenChecks.js\":\"353e584f676b1477\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/referencesMirror.js\":\"fafce316886aa136\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/rowJson.js\":\"a370a9f1c48a1c54\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/schedule.js\":\"97c551e262b98958\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/data-integrity/store.js\":\"9888749cdc0eb93b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-maintenance/action.js\":\"c2ff669a505b0fc4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-maintenance/index.js\":\"72c72107012f624b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-maintenance/plugin.js\":\"98270861c5cf0dc0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"c324b45fb9508a9a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/actions.js\":\"04dd19671d73164a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/changeMarker.js\":\"7741e55241f2138f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/diagnostics.js\":\"90bf11a8c2ac0882\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/fileSystemAccess.js\":\"8d06f8a0a1f66d2e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/filenames.js\":\"8f4b6b5b65c88443\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/index.js\":\"6f0a7607007fce47\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/mirror.js\":\"1a09fd6eeb15d37b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/runLock.js\":\"d2daaaf14b2a1ceb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/runtimeHealth.js\":\"e2265ab4cc437a4c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/schedule.js\":\"b089dbb869b11601\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/db-mirror/store.js\":\"b1cda1e863bb0920\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/default-themes/index.js\":\"80e4355e59032dae\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/default-themes/themes.js\":\"c25a53dc452f22c5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/diagnostics/facet.js\":\"460fb8cad73469cd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/diagnostics/useDiagnostics.js\":\"2229377fe7f33f74\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extension-prompts/dismissals.js\":\"9da486fa75e8fd61\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extension-prompts/index.js\":\"901e908f4689a50c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extension-prompts/status.js\":\"fd553ba2bd19d16a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extension-prompts/store.js\":\"c101fea24ab8f20c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"5822cebed5d58f8b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/ExtensionsSettings.js\":\"84b97e2039dab9cb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/actions.js\":\"dd9594338d1ef0fb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/config.js\":\"1b031d6952374b49\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/dataExtension.js\":\"9b3d740153962412\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/effect.js\":\"0dae03b8b27cfd14\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/index.js\":\"50a3834f64ca9067\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/propertyEditorOverride.js\":\"43c59b6821900f51\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extensions-settings/useToggleTree.js\":\"161367a4953dbd91\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extract-type/ExtractTypeDialog.js\":\"bbae72db9dbaba5a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8a8af40276390063\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extract-type/PropertyShapePicker.js\":\"5e8ab40242b9785b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extract-type/action.js\":\"4ff11f0cfc12df6d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/extract-type/index.js\":\"5cb6f1d985198e1d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/find-replace/FindReplaceDialog.js\":\"34b92c198fe97d13\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/find-replace/HeaderItem.js\":\"05ba37414a1da1cf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/find-replace/dataExtension.js\":\"7129df2c9132779b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/find-replace/index.js\":\"30e2a6e6bf385751\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/find-replace/search.js\":\"a04ffc47d71ac752\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/find-replace/toggleStore.js\":\"c0db97d2802db039\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/LocationPropertyEditor.js\":\"8c5aa5fd2fe7d097\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/MapView.js\":\"d2825920badd336b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/blockTypes.js\":\"6881641607a56e12\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/codeMirrorExtensions.js\":\"5eaa71c445725236\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/createOrFindPlace.js\":\"0819b3a453a5f0c4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/currentLocation.js\":\"5ddc01843e2fdee4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/dataExtension.js\":\"dcb1fd23d59ebf03\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/geoContentDecorator.js\":\"f28a6bd46bfe75f5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/googlePlacesClient.js\":\"65168c804917c7e2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/index.js\":\"a0979ee08e9a87cf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/locationsPage.js\":\"fa27d35b2c293549\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/mapViewport.js\":\"41e8f55dff08d731\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/pickCurrentLocation.js\":\"b55bbf8b1a518b0b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/placeAutocomplete.js\":\"c852f24acb5a87b5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/placeNameCollision.js\":\"e3a280cb89af0496\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/properties.js\":\"2843efd3ccb1c869\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/propertyEditorOverrides.js\":\"37f558ecf45baa0d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/query.js\":\"e71d99ac2c6970fd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/geo/usePlaceSearch.js\":\"8f31323ddf18f916\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"50b600a55196a783\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"906eaf243fe4b9d5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"24add9d8a720aaf9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/config.js\":\"2d943b45d25da925\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/dataExtension.js\":\"60ef14fbde19a8ae\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/facet.js\":\"c040dde762b53c9a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/grouping.js\":\"9c3f35697ca30625\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/index.js\":\"4dd5de91ec304958\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e25901728a2f29ea\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/query.js\":\"79bf8e4a0ceab68a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/resolveConfig.js\":\"0f85654999d077a7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"d0ca3cf42e6d0ba1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"db74109c8b07b060\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/HtmlDocumentContent.js\":\"566d451f8771d564\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/HtmlFrame.js\":\"e143ccdddb6d8f2d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/actions.js\":\"f5e48d3312ec1a22\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/blockType.js\":\"3c6f26e22a047309\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/confirmRunScripts.js\":\"89824df9bec873c5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/dataExtension.js\":\"8e3c7acfca628219\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/frameAnnotations.js\":\"f9fa77a5c7360bac\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/frameDocument.js\":\"4967c6bbd2c3d4ec\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/frameTheme.js\":\"a9561a96922e8a2c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/index.js\":\"cd7ff4269f20a36f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/scriptConsent.js\":\"cfa5f716388e1bb4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/sourceMap.js\":\"5124686e4dbcb0b1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/html-document/useDocumentScripts.js\":\"9b80a2552325c870\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/interaction-metrics/index.js\":\"43bcea50a3520058\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/interaction-metrics/record.js\":\"95ca4d236d76ba12\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/interaction-metrics/recordStore.js\":\"cebf0999d0cb5d4d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/interaction-metrics/responsiveness.js\":\"6dace2a489c9533b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/interaction-metrics/schedule.js\":\"97afd1121357c36a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/interaction-metrics/sessionContext.js\":\"31bd32a3c7af5d7f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"b20f8fc66f7d08bb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"3fc8161ff4e9269f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/actions.js\":\"6261607475d54b50\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/config.js\":\"a49674630d668011\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/dataExtension.js\":\"ac2410a4588f5c25\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/effect.js\":\"3886e19b9e44ddb9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/index.js\":\"cd054c8969ded0e4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/keyCapture.js\":\"128f762ac01e2b80\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/overrideStore.js\":\"0cfa7600bd129951\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"65498c5f381eeb08\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/left-sidebar/HeaderItem.js\":\"0ea4436c7a2c1df8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/left-sidebar/LeftSidebar.js\":\"b55ddf4632f7feb7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/left-sidebar/actions.js\":\"90e085b9051248cd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/left-sidebar/facet.js\":\"90f2d42b7a87843e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/left-sidebar/index.js\":\"2fad350bd3b1bc4e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/left-sidebar/shortcuts.js\":\"fb90f2e03319cb35\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/left-sidebar/toggleStore.js\":\"82f97b295aa32a80\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/merge-blocks/MergePicker.js\":\"36d92001b1db53c6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/merge-blocks/index.js\":\"ce7d84d9f12f2f1b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/merge-blocks/mergeAction.js\":\"89813c1c6a9c6134\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/merge-blocks/strategy.js\":\"467717724f8f5544\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-bottom-nav/Button.js\":\"c7346e74d5282a69\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"a5c0ab051c222d61\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-bottom-nav/defaultItems.js\":\"ae41ea53b3498427\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-bottom-nav/facet.js\":\"2a17a14c1d6ba8a5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-bottom-nav/index.js\":\"b6917a911d9329e7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"64e939af57b406a3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-keyboard-toolbar/actions.js\":\"bd7ea168ed578cfc\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"ab9b0312f7fd9922\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-keyboard-toolbar/facet.js\":\"adc58d1e859f0c34\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/mobile-keyboard-toolbar/index.js\":\"e6ca6ba0c28c22a7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e8b8ea7f3ef076f3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/move-blocks/blockSubtreeMembership.js\":\"d37005bb7d077465\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/move-blocks/contextMenuItem.js\":\"c56d90ca395ef915\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/move-blocks/index.js\":\"62de4f694d6b844d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/move-blocks/moveAction.js\":\"60dd10e9a0f60799\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/move-blocks/moveBlocks.js\":\"aa662fb6100ea40c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/move-blocks/selectionAfterMove.js\":\"d3624a7652c039cd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/TutorialBanner.js\":\"92cb9428d2ccca08\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/action.js\":\"cde948a2736d67da\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/bannerDismissal.js\":\"55862bf150b0e4bb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/documents/cheatSheet.js\":\"7e471d5679b14293\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/index.js\":\"318c9fb020d77558\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/keys.js\":\"84cc3c955712b6b6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/landing.js\":\"1da098413d2a7ed7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/outline.js\":\"090b4c769deff198\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/onboarding/seed.js\":\"bacf07be24189ec2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6dd823602bb6c8a9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/analyze.js\":\"a6dd161f03d222ff\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/diagnosticsSource.js\":\"f342bdf533a02f67\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/index.js\":\"868fc51dca546826\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/load.js\":\"35c057fa75706f17\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/monitorRun.js\":\"4f3cd3346978f96d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/schedule.js\":\"cae4caeb48700ebd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/series.js\":\"6c3951fec6336699\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/store.js\":\"336a038f0eb706f6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/trendAction.js\":\"bd5d671ed6544e2b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/perf-monitor/verdict.js\":\"ea49859937d5ef7b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/plain-outliner/clickToEditAction.js\":\"0202256874326709\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/plain-outliner/index.js\":\"bb8ad5c25ab116e4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/plain-outliner/interactions.js\":\"785d36d51a6035b0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e566ea9d8c12fa10\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/MigrationGate.js\":\"3192d72e1fa87868\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/MigrationGateDialog.js\":\"21814d77cdd1c754\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/action.js\":\"02fbba9076d70a25\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/index.js\":\"d49e66df6a905c39\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/localRunMessage.js\":\"cf38b78dff9f447f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/plugin.js\":\"e4ef2dd6946e275e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/progressReport.js\":\"d312c65eb589880a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/properties-migration/sweepProgress.js\":\"155ecda279ebe764\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/FieldRowRenderer.js\":\"740f69a462135502\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/ValueRowRenderer.js\":\"ac63cd6a3389153b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/actions.js\":\"34cf52ea348e41eb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/autocomplete.js\":\"ad27b093e3dde075\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/fieldRow.js\":\"10738b2e9720c019\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/index.js\":\"9f0e82e4122b1d3f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/referenceWarning.js\":\"e838c7c948ee72c9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/valueAutocomplete.js\":\"b777d798a40d753c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/property-rows/valueSchema.js\":\"915a164574c8d086\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/quick-find/HeaderItem.js\":\"c9fa30654672db32\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/quick-find/QuickFind.js\":\"64db5a18ba6916c1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/quick-find/index.js\":\"9bb553a77c9da1b5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/quick-find/recents.js\":\"197af2ad73cb0d5e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/quick-find/resultItems.js\":\"d9a44d14583b545c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/quick-find/selection.js\":\"02aa7ea1ab93a314\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/quick-find/toggleStore.js\":\"6599c78fd6d3c3cd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/recents/HeaderItem.js\":\"68385fff7eb26be2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/recents/RecentsPageBlockRenderer.js\":\"e402feac0949076b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/recents/grouping.js\":\"1ef266613512767d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/recents/index.js\":\"272ba3af5efb5f58\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/recents/target.js\":\"203f9cbe05d1d403\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/codeMirrorExtensions.js\":\"1ea945b0a57a9ec4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/contentPrefill.js\":\"913b5a1f91e8732f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/dataExtension.js\":\"04d668f254066faf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/index.js\":\"b7dca08d54546099\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"f0695f4a2c68eebb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/invalidation.js\":\"10d3f3e4171014ca\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/localSchema.js\":\"0782217779f6d813\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/blockrefs/index.js\":\"45259a9f7ef5bf46\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"7a9779715431441f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/index.js\":\"86349e843f82137f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/referenceNode.js\":\"02daf63d7d2ebf9d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/remark-reference-occurrences.js\":\"7fd68b7af6ae341d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2dc0072c6df8c34f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/wikilinks/index.js\":\"733d8c2996aa77e8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"540a6507816d967d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"c4e82346018c6e5c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/mergeRetargetProcessor.js\":\"0ea7ff31a62d6266\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/parseFence.js\":\"4372048ea8577a8b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/referenceParser.js\":\"b8e62e9eee876021\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/referenceProjection.js\":\"9d61af7a65fe637b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/referencesProcessor.js\":\"78ca14b44ae395f5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/renameProcessor.js\":\"b77354156901aa68\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/references/spanReplacement.js\":\"fc3c598df801695c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/rich-paste/htmlToOutline.js\":\"15c0ba49e6e75fd8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/rich-paste/index.js\":\"ea119bcc7c495abd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/rich-paste/normalizeClipboardDom.js\":\"44089cbdce2281a3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/rich-paste/pasteDecision.js\":\"ee052092769af0d7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/action.js\":\"aca5b5b4b4839ba6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/blockIds.js\":\"5eb9661ea8fedc5d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/content.js\":\"1f427768f6cf3868\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/effect.js\":\"8c4eb5b5a6d657f4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/ids.js\":\"fb1a39de93763e58\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/import.js\":\"32f836271986d2bb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/index.js\":\"d3c02f9b93d22feb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/plan.js\":\"ca6d3a748bde5392\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/plugin.js\":\"de239b4bbaa53718\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/promotion.js\":\"d5ea1de80817de26\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/properties.js\":\"5d0b5ddcb0533734\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/references.js\":\"9d55e9b8b496a345\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/report.js\":\"6c88ffc0db848b86\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/roamMemo.js\":\"b42653671ace9bbf\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/runtime.js\":\"056e3b9e446f9c9f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/schemaReconciliation.js\":\"06cf7fe5ace8ccf5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/srsMarkers.js\":\"77223f936baf51de\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/todo.js\":\"7100e0ec6045cec0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/typeCandidates.js\":\"105b18f6843932a3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/roam-import/types.js\":\"dc5a9b0e12092e36\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/search-health/index.js\":\"0874aac2ab27fea3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/search-health/store.js\":\"b079d8cf027906a9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/shortcut-help/HeaderItem.js\":\"c0ae78baffb6bff4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f074809ed04edb20\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/shortcut-help/index.js\":\"06d12e9ab0a9ff7c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/shortcut-help/model.js\":\"6769f219a4a3d1e2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/shortcut-help/toggleStore.js\":\"500da02d3bf266e0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/shortcut-help/useKeyInspector.js\":\"9e24b0a7bf783817\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"43c708fae5504c3c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/spatial-navigation/ShellDecorator.js\":\"d06992f87244d49e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/spatial-navigation/actions.js\":\"f6ba45476e1fff80\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/spatial-navigation/exclusionsFacet.js\":\"0b576f99436501c8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/spatial-navigation/index.js\":\"d4a0f1704182a669\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/spatial-navigation/shell.js\":\"e64d3390767146da\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/spatial-navigation/surface.js\":\"a7ea4dd447b57873\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/spatial-navigation/walker.js\":\"fb80e6b2d10055c1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/RescheduleToast.js\":\"343e1171be46d9d8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/dataExtension.js\":\"c647694a2c033cee\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/index.js\":\"315be12158a6bfa3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/indicator.js\":\"fc63a8cf8f24f8a0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/moveSrsState.js\":\"db62207c5fb23b4c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2da103ed8515be58\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/scheduler.js\":\"0db5afccbba5e236\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/schema.js\":\"a990006a1b03c5c1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"25c20e1c030d660a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/srsClipboard.js\":\"a188c6619ca7a0fe\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b73fe3f775fd00fb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/DailyNoteReviewHint.js\":\"990d6ea9ec04e55c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/DeckPicker.js\":\"39a0e9bca5057c30\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/ReviewControls.js\":\"766776f20b8befa5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/ReviewDeckRenderer.js\":\"2c966597fbc626ab\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/ReviewSession.js\":\"2782f95a0f1acaea\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/actions.js\":\"29745a99f335f5d9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/archive.js\":\"b8961b7610709dea\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/dataExtension.js\":\"89c88015fcf5ce47\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/deck.js\":\"feab553d30c843e4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/dueQuery.js\":\"20ad18f53044f3a4\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/gradeDecision.js\":\"06fa90a7581d08b0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/index.js\":\"3258e4bd24fca514\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/keyHints.js\":\"67a658d32d110175\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/reviewCardLayout.js\":\"b27c6b5cb9de542e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/reviewProgress.js\":\"55083be3b6485f48\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/schema.js\":\"56e34ff533b2b8fd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/srs-review/useDueCards.js\":\"7053d682c95d65a3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/startup-metrics/index.js\":\"1abcefdf0fef9d41\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/startup-metrics/record.js\":\"c1b2383e725546dd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/storage-persistence/index.js\":\"68744d5551a66319\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/storage-persistence/persistenceStatus.js\":\"77a5a30991e3697d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/storage-persistence/requestAction.js\":\"a545e5aa47ae23f3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/supertags/TypeChipsDecorator.js\":\"abcf592e666e5cfc\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/supertags/codeMirrorExtensions.js\":\"039758c4fb6f63d2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/supertags/index.js\":\"67c239f010b3c3b0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/supertags/typeAutocomplete.js\":\"b0139e57fb5dcd1b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"0c3404204b00ea76\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/swipe-quick-actions/actions.js\":\"9f0b584d8fbf9b4b\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/swipe-quick-actions/anchor.js\":\"2bcf072968b1595f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/swipe-quick-actions/events.js\":\"77a283ec3ddee8e3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/swipe-quick-actions/gestureActions.js\":\"aec2ca1f44b35f7a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/swipe-quick-actions/index.js\":\"6476edf922cb4e9a\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"358a7a38c768c233\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/sync-metrics/collect.js\":\"7f944746c25a4437\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/sync-metrics/index.js\":\"15ff0d1a6772a185\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/sync-metrics/record.js\":\"d6aaf0648c3f336d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/system-status/RejectionDialog.js\":\"28f7a7dffd4c780c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/system-status/SystemStatusHeaderItem.js\":\"41e11f90ea6dd98f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/system-status/index.js\":\"211bb18149047c71\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/system-status/model.js\":\"1adccbf422ce5071\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/system-status/queueCounts.js\":\"062c32832348ad30\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/system-status/rejectedHelpers.js\":\"610d0a55d7ea81e8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/system-status/rematerializeAction.js\":\"5b92e4554cd14085\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/system-status/useHysteresis.js\":\"a22d9329cec9fc89\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/ColumnHeaders.js\":\"0095a82fd5dfc71d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/QueryUi.js\":\"ecb58274bc2a2565\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/TableLayout.js\":\"54cfa81b87fa8e93\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/actions.js\":\"8b642a3173115913\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/cellEdits.js\":\"d8575376a65bb577\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/childrenViews.js\":\"38c53cdb8a7ad712\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/columns.js\":\"2a1c1365f6179ed3\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/controller.js\":\"8d2bdddbc89a7e84\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/convert.js\":\"728e2e7850e12aa8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/dataExtension.js\":\"21bd1ba08db45c37\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/index.js\":\"e3ea351505e99e98\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/keys.js\":\"9f02a97a13447515\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/model.js\":\"457390ac68e60616\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/query/QueryText.js\":\"e23fd9cff01b55ae\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/query/backfill.js\":\"b43e43f20a17b2bb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/query/completion.js\":\"6d77c488cf659b47\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/query/format.js\":\"9f3f40ef8a1816ce\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/query/parse.js\":\"aad88780f07b2767\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/query/queryValue.js\":\"64ad4a1059660f6d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/query/registrations.js\":\"b2064f5a6369e997\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/query/source.js\":\"a8422542154afcb0\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/registry.js\":\"2e152b5989d9e4c8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/rowGutter.js\":\"321e9f8b4d640ca8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/rowVerbs.js\":\"4ca21cf6d81d343c\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/schema.js\":\"9a999f59be4d9f66\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/tables/sort.js\":\"8baeb5ca6eb28088\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/theme-toggle/effect.js\":\"635592516262d16f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/theme-toggle/index.js\":\"29b1d38a2746b390\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/theme-toggle/theme.js\":\"63f342011e060b2d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/todo/actions.js\":\"dff78c673e0fd61d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/todo/dataExtension.js\":\"096381e8d5a9d4cd\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/todo/index.js\":\"781193973ad996a2\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/todo/schema.js\":\"c26158cd81f80a1e\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/touch-selection/TouchSelectionLayer.js\":\"7ab93b2700f898ba\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/touch-selection/actions.js\":\"0fa04c36f52c7a12\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/touch-selection/defaultItems.js\":\"4ca0280dccbc4caa\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/touch-selection/facet.js\":\"99b9a98c00d67b99\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/touch-selection/holdRecognizer.js\":\"8e22b386e03a7c02\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/touch-selection/index.js\":\"916a0e449e827bdb\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/update-indicator/UpdateIndicator.js\":\"3942179bdc9e276d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/update-indicator/index.js\":\"4a5a5988e9bd2bd5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/update-indicator/loadTimes.js\":\"3af393d60ecb72d5\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/VideoNotesRenderer.js\":\"a0e4b18b81fb85a1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/VideoPlayerRenderer.js\":\"297b4af9dda5389d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/VideoTimeStamp.js\":\"7d1036dd767101f9\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/actions.js\":\"395417d1ff882ff1\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/index.js\":\"2fde6bf0551221d7\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/markdown.js\":\"add0854e7e31bc18\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/notes.js\":\"c36f0d2b6cf284b8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/registry.js\":\"280b93cecf77e548\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/remark-timestamps.js\":\"558a5c3ddefe4836\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/video-player/view.js\":\"9a5f82d7cf7e5804\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/vim-link-hints/LinkHints.js\":\"2c7636dd632bbec6\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/vim-link-hints/index.js\":\"b424b29cdfed2c57\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/vim-link-hints/model.js\":\"7129eeb3a2dbea41\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/vim-link-hints/settings.js\":\"259135585fe2c5f8\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/vim-normal-mode/actions.js\":\"92cb8720eef3db0d\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/vim-normal-mode/index.js\":\"b95b583d5fae9a06\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/vim-normal-mode/interactions.js\":\"0dfbd4d44645792f\",\"/knowledge-medium/pr-preview/pr-1986/src/plugins/workspace-header/index.js\":\"3a43ba9b837b7d1f\",\"/knowledge-medium/pr-preview/pr-1986/src/registerServiceWorker.js\":\"5afd0ba47577b5f8\",\"/knowledge-medium/pr-preview/pr-1986/src/requestPersistentStorage.js\":\"b3c5a25c3395000d\",\"/knowledge-medium/pr-preview/pr-1986/src/services/authRequestDeadline.js\":\"d61b796bdce2d339\",\"/knowledge-medium/pr-preview/pr-1986/src/services/authStorage.js\":\"cc695f84e89ec7a5\",\"/knowledge-medium/pr-preview/pr-1986/src/services/powersync.js\":\"b797e521a9467621\",\"/knowledge-medium/pr-preview/pr-1986/src/services/supabase.js\":\"efd740bee2db64d1\",\"/knowledge-medium/pr-preview/pr-1986/src/services/uploadErrorClassifier.js\":\"7be94bd8f9ab84ce\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/ActiveContexts.js\":\"cd5967f643e6e97c\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/HotkeyReconciler.js\":\"c82df1b6743197e7\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/WipeLocalDataDialog.js\":\"e0a7c291b4cb6666\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/actionDispatch.js\":\"32ba3a48073d667e\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/actionKeyHints.js\":\"7260ed1272684beb\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/actionRefItems.js\":\"0516d263dced9053\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/applyKeybindingOverrides.js\":\"c61ff4f1b41d363b\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/blockActions.js\":\"347ccba0ee763e38\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/blockMergeGesture.js\":\"25499e55e8f0ac2f\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/canonicalizeChord.js\":\"01805e0504094a23\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/defaultContexts.js\":\"2a3a2258762b8303\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/defaultShortcuts.js\":\"7fbe30f6923d142d\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/effectiveActions.js\":\"564f786be9753abd\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/formatChord.js\":\"c06dff3f97ddaf76\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/gestureAction.js\":\"e1dba257e7b11b2a\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/gestureBinding.js\":\"6866444401192e3e\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/holdRegistry.js\":\"e8d0229d3bc2cde5\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/keybindingConflicts.js\":\"49325088f91fa32f\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/keybindingOverrides.js\":\"08873229e3672fae\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/pointerAction.js\":\"c49b40b7953b9b8b\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/resolve.js\":\"73f65fe28048460d\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/runAction.js\":\"e699b06e958802fc\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/sequenceMatcher.js\":\"085eae33de5826b1\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/types.js\":\"a1c3e272abfe3a86\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/useActionContext.js\":\"5d6878cf6825219f\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/useActionDiscovery.js\":\"2bb9598840763c12\",\"/knowledge-medium/pr-preview/pr-1986/src/shortcuts/utils.js\":\"d88e113e6f45d739\",\"/knowledge-medium/pr-preview/pr-1986/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1986/src/sw/bootStore.js\":\"29af465ced490601\",\"/knowledge-medium/pr-preview/pr-1986/src/sw/previewDatabases.js\":\"1f751fad24a75d26\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/byteTransform.js\":\"73382ce5bc0a3e0a\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/attachmentCleaner.js\":\"dc2a483648f6e8c2\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/bundle/attachmentParts.js\":\"a3f2812ebd97b78f\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/bundle/bundleParts.js\":\"9fc82ec7b64f35cd\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/bundle/bundleRecord.js\":\"5d35a49082ff99cc\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/bundle/manifest.js\":\"2a11c8b84dd13cb1\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/bundle/takeBundle.js\":\"ef19a54d54cfda03\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/bundle/verifyBundle.js\":\"1060613a170137a5\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/cleaningStage.js\":\"8a5fc7ed54d1f2b1\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/conversionKey.js\":\"3bffc9442c3f608c\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/conversionServer.js\":\"348509f048fcd751\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/flip.js\":\"82e9a857866dcba7\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/flipAttempts.js\":\"7047599d9f46c49a\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/pages.js\":\"73cef17391a90fb8\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/preflight.js\":\"19147af1310e7ec1\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/reseal.js\":\"7090bffd6d4ce888\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/runConversion.js\":\"4dab108df32db4be\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/runLock.js\":\"795d67179fef3d63\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/sealing.js\":\"fa74f20f2591161f\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/sealingStage.js\":\"9820bf391667bc0c\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/stage.js\":\"89a4d0bcc90073b7\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/conversion/verifyReseal.js\":\"3bc796baac7d1a2d\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/aad.js\":\"442f0c6ede58c332\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/aead.js\":\"0b9d47a4bd793953\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/base32.js\":\"fd223eb2500289d5\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/base64url.js\":\"600bc421a9852910\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/binaryEnvelope.js\":\"fed59cdee2ecb01c\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/byteAead.js\":\"ee40aa68ad9e8943\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/canary.js\":\"835423bf33ae48ac\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/contentHash.js\":\"d9ead39bb178825e\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/contentKey.js\":\"b1073a7aa09edf92\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/derivedIdNamespace.js\":\"da8f2de5959f5dbe\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/envelope.js\":\"14316d829798062f\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/hex.js\":\"0097157fbf5377c9\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/sha256Hex.js\":\"41eea9b78f1deabf\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/crypto/workspaceKey.js\":\"ad85d71e1693cb19\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/conversionState.js\":\"fa4057bcf507032a\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/flows/createEncryptedWorkspace.js\":\"77ebb0a0b0ff81bb\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/flows/pastedKey.js\":\"29f3b009ddfa1397\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"18a1039e72e1ea32\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/flows/upgradeWorkspacePin.js\":\"a1b2417e5287331a\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/keyStore.js\":\"ca1ad2937c63f1dd\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/mintWorkspaceKey.js\":\"ed666eebd6b5e215\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/modePin.js\":\"e48e571bc8717e90\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/openWorkspaceKeys.js\":\"92375c2230c6533e\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/resolveWorkspaceEntry.js\":\"0a34089218306d3b\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/resolver.js\":\"f1569322e3ba2edd\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/keys/workspaceAccess.js\":\"76fe720b4c030216\",\"/knowledge-medium/pr-preview/pr-1986/src/sync/transform.js\":\"78792dfa21aaa993\",\"/knowledge-medium/pr-preview/pr-1986/src/themeBootDefaults.js\":\"1b3f40d7864dc86b\",\"/knowledge-medium/pr-preview/pr-1986/src/types.js\":\"1a442b82cdf32167\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/ClientLocalSettings.js\":\"6c5d16fc35067561\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/abortableSleep.js\":\"6e445b541cbaead2\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/array.js\":\"66d13cd0bb6b12a4\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/backlinkAutocomplete.js\":\"bb8087b1c8b9f65e\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/blockCrumbs.js\":\"d1656805467ab084\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/blockrefAutocomplete.js\":\"57a948309be724b9\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/cadencedIdleJob.js\":\"b077ba07a175367a\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/callbackSet.js\":\"95568cb275be5c78\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/clientId.js\":\"83e057294986f4ab\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/codemirror.js\":\"ddb216fe19bbc0dd\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/codemirrorCompletion.js\":\"7b5efe90df92aac6\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/copy.js\":\"3ad84245ef8e8cba\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/dailyPage.js\":\"6d868c0c646861f8\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/dbForensics.js\":\"4f3bbcf101c6331a\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/dbForensicsHooks.js\":\"f5b343f043d504dc\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/deleteBlockThroughUi.js\":\"739494d923ab01dc\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/dialogs.js\":\"57243ab7c268f75d\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/dom.js\":\"779c803481789bba\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/downloadBlob.js\":\"ed607063143fc643\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/drawnWalk.js\":\"9bdedd4190d05b55\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/exportSqliteDb.js\":\"bfbd7bf9935d6007\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/fileSystemAccess.js\":\"f189a325af5797e4\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/flipSlide.js\":\"5d5a6026160a43c9\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/fnv1a.js\":\"390d71ce68f0e721\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/formatBytes.js\":\"45cbd1a9c983e6cb\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/fuzzyRank.js\":\"806a7e63fb2b3c32\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/idbKeyedStore.js\":\"1ea61fa4803c0ad7\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/idleCallbackPolyfill.js\":\"454f5517b1e5612f\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/keyboardAwareScroll.js\":\"3413e3881ea9f0e2\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/keyboardViewport.js\":\"ba70a3dbc2f52163\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/lastWorkspace.js\":\"5efefe71ee8659dd\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/layoutColumns.js\":\"74459d07401caea1\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/layoutSessionDom.js\":\"7eaff913a1b6fc8b\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/layoutSessionId.js\":\"7f9becda5b6582ce\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/linkClickGestures.js\":\"84e3d0aaa345a463\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/linkTargetAutocomplete.js\":\"6d68aade8f727fdc\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/localDbCorruption.js\":\"cc4c7599bb9dd774\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/localDbRecovery.js\":\"f5f74588234eb969\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/markdownParser.js\":\"fc1a8095b085e193\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/memoize.js\":\"2a7847a283103e29\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/nameFieldCommit.js\":\"98e62995377309d9\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/nameList.js\":\"90b5606b99f00861\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/navigation.js\":\"b65aee82992b0d57\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/omnilinerNamespace.js\":\"b75cedb5a3747457\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/opfsPageScan.js\":\"1f67bc8ef63a481c\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/panelClearance.js\":\"e6e3d5f28008df8f\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/panelHistory.js\":\"499362cc542626fa\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/panelLanes.js\":\"6c99d7fe772b6de1\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/panelLayoutProjection.js\":\"1c9df17ecf3452b2\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/panelScrollAnchor.js\":\"2364d6d6c09133bb\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/panelUrlFlags.js\":\"c6807d19c8c75660\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/platform.js\":\"6299a72e1bf5e009\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/pluralize.js\":\"75a46bff37ca2a8b\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/propertyCreation.js\":\"e3cce2129e1de438\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/propertyNavigation.js\":\"ac8c6c347465fca0\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/propertyValueContext.js\":\"b2793b9451d67b85\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/react.js\":\"5fc65c6b425ecbc9\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/relativeDate.js\":\"bb5a4c0a7a8d06b5\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/relativeTime.js\":\"418fc948c1ae9dcd\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/renderScope.js\":\"1d42fb0b579d8891\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/resolvedThenable.js\":\"29729f34aa463b53\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/routing.js\":\"4abad1b0bd67c915\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/safeMode.js\":\"e21cdd53f1a55897\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/scheduleIdle.js\":\"6499f2ad4b9fcb53\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/screenWakeLock.js\":\"859de02783552656\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/selection.js\":\"e6ee40c77376eacd\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/softKeyboardGrab.js\":\"7bdc75aa53245042\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/startupTimeline.js\":\"85e12d91e7fd65e3\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/state.js\":\"09079c9fcbd1ce3b\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/string.js\":\"32b852212c756f10\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/surfaceZoom.js\":\"54d8ccecb6916e9a\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/time.js\":\"37984bc79e2ef3fc\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/toast.js\":\"153a14c52f7c6f9f\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/toggleStore.js\":\"b31266e846181894\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/untilStopped.js\":\"d5e7be114798d897\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/userActivity.js\":\"59759f54a1538928\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/viewTransition.js\":\"19ab8824beaba990\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/viewport.js\":\"6abdb966ebf4a704\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/webLock.js\":\"0b2bbde7c76fedc9\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/workspaceRecovery.js\":\"9487e5aaecd4c28a\",\"/knowledge-medium/pr-preview/pr-1986/src/utils/workspaceSnapshotStore.js\":\"4700a87f9f5d91ab\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-compiler-runtime.js\":\"52f8be23e30b36a6\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-dom-client.js\":\"fa1bc07d7a2c7aea\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-dom-server-edge.js\":\"dfd13ba1e7f076d8\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-dom-server.js\":\"1d95b2cde4b9679b\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-dom-static-edge.js\":\"d0d25909c31f834f\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-dom-static.js\":\"75ec2108cf7ac17a\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-dom-test-utils.js\":\"93c9642cdc1ea6be\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-dom.js\":\"f63ea01a4eca4580\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react-jsx-runtime.js\":\"777871906b5b0a62\",\"/knowledge-medium/pr-preview/pr-1986/src/vendor/react.js\":\"4228cf3a14b2a1bc\",\"/knowledge-medium/pr-preview/pr-1986/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1986/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1986/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

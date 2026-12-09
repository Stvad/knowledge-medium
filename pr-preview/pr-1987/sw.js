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
		buildId: "8e141cd5876c-ef4026ac",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/\":\"92120f0090be5459\",\"/knowledge-medium/pr-preview/pr-1987/index.html\":\"92120f0090be5459\",\"/knowledge-medium/pr-preview/pr-1987/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1987/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1987/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1987/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1987/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-1987/assets/FacadeVFS-CgbQnN93.js\":\"ff4bee1252560344\",\"/knowledge-medium/pr-preview/pr-1987/assets/OPFSCoopSyncVFS-B_QKJ6wL.js\":\"cea3405516648da5\",\"/knowledge-medium/pr-preview/pr-1987/assets/OPFSWriteAheadVFS-JSpYEJYP.js\":\"261bfa9f6b3e3024\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-BJXSZyc1.js\":\"e19205c06fccc8f6\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-async-BffP3XN_.js\":\"8b54645e04162a2f\",\"/knowledge-medium/pr-preview/pr-1987/assets/worker-C9slDogv.js\":\"ea0e1a2166e000b4\",\"/knowledge-medium/pr-preview/pr-1987/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1987/chunks/app-DVsYu6es.js\":\"133e374b7db17c91\",\"/knowledge-medium/pr-preview/pr-1987/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1987/index.js\":\"63d0615fd4982486\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1987/assets/AccessHandlePoolVFS-BOtpMF6X.js\":\"86903a5d628a5d16\",\"/knowledge-medium/pr-preview/pr-1987/assets/IDBBatchAtomicVFS-DMjZNiLC.js\":\"f20d14467790c7d2\",\"/knowledge-medium/pr-preview/pr-1987/assets/MemoryVFS-CmctubJD.js\":\"e513d9e6d7b7e994\",\"/knowledge-medium/pr-preview/pr-1987/assets/SimpleOpfsFileSystem-BirkTspu.js\":\"e94eda7070fc8614\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-BOUTJOFz.js\":\"ac915544f2c9ab91\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-async-bdj5n03e.js\":\"5b77550da80e7239\",\"/knowledge-medium/pr-preview/pr-1987/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1987/chunks/AccessHandlePoolVFS-M2qNnKC_.js\":\"12d6f6d239f3cdfd\",\"/knowledge-medium/pr-preview/pr-1987/chunks/FacadeVFS-qWT-wmx-.js\":\"7cbac45a1cffd99d\",\"/knowledge-medium/pr-preview/pr-1987/chunks/IDBBatchAtomicVFS-DhCx7AkZ.js\":\"287f6044ccfd523a\",\"/knowledge-medium/pr-preview/pr-1987/chunks/MemoryVFS-TkzcNBL2.js\":\"1289cb92b473873c\",\"/knowledge-medium/pr-preview/pr-1987/chunks/OPFSCoopSyncVFS-BpivCBBt.js\":\"ef5d2448a66d6002\",\"/knowledge-medium/pr-preview/pr-1987/chunks/OPFSWriteAheadVFS-DV_pIR2O.js\":\"e8f4e18813c0ac54\",\"/knowledge-medium/pr-preview/pr-1987/chunks/Preview-BTZEmN80.js\":\"ef3326cad791a9a8\",\"/knowledge-medium/pr-preview/pr-1987/chunks/SimpleOpfsFileSystem-B7Xhw8rU.js\":\"f29f1d96cd4dd8dc\",\"/knowledge-medium/pr-preview/pr-1987/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1987/chunks/card-C1Z8mlb7.js\":\"fc5140d61857a7ab\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-C2m4i49H.js\":\"967bcd8f98c6b76d\",\"/knowledge-medium/pr-preview/pr-1987/chunks/freezeExtensionImports-wpeYNGER.js\":\"ec2bb0d8396a81b2\",\"/knowledge-medium/pr-preview/pr-1987/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1987/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1987/chunks/mc-wa-sqlite-CwSH3k4-.js\":\"aa2c4b35ebc7669e\",\"/knowledge-medium/pr-preview/pr-1987/chunks/mc-wa-sqlite-async-DAZn4Kql.js\":\"8572e7733b630050\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-B8Q1zhMh.js\":\"d2bee03511e742ac\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-BJKR1Hyy.js\":\"ca9e444b28f4847a\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-Bk24dEMT.js\":\"856165c04bb1b5a2\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-C2l6H5Hb.js\":\"d5128f33e7a19682\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-CPt0sADs.js\":\"7cd5b9da681d25d1\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-Cef_ecYT.js\":\"5df15b5f1e78ef7e\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-DtvBN2lx.js\":\"40ef51b9486d9ad4\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server-legacy.browser.production-DtiN3YbP.js\":\"320e34f1f75e02b9\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server.browser.production-tP7oNiC7.js\":\"c14b2312c9db0f14\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server.edge.production-CQNbboKC.js\":\"27e953d4e723b78a\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-httZCd1U.js\":\"41780612b32c1ae3\",\"/knowledge-medium/pr-preview/pr-1987/chunks/server.browser-SMlg35pe.js\":\"18abb595ea3342f9\",\"/knowledge-medium/pr-preview/pr-1987/chunks/textarea-BeMrIcwi.js\":\"ab0fe956b963cb82\",\"/knowledge-medium/pr-preview/pr-1987/chunks/ui-FxAd36je.js\":\"414184ce43ba0eee\",\"/knowledge-medium/pr-preview/pr-1987/chunks/wa-sqlite-DFaeuuFn.js\":\"d5115caf3261c03c\",\"/knowledge-medium/pr-preview/pr-1987/chunks/wa-sqlite-async-CPPxZzVN.js\":\"e5a730993b6fb588\",\"/knowledge-medium/pr-preview/pr-1987/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1987/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-1987/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1987/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1987/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1987/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1987/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1987/src/App.js\":\"940d893fcbe30120\",\"/knowledge-medium/pr-preview/pr-1987/src/appUpdate.js\":\"16e0303653736248\",\"/knowledge-medium/pr-preview/pr-1987/src/appVersion.js\":\"6cb8c2ecc62edd37\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/initialLayout.js\":\"8f9efb09c75b9825\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/openWorkspaceData.js\":\"ea91c1c6fc326634\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/resolveWorkspace.js\":\"ef0acd104872f694\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/workspaceBootstrap.js\":\"8d9f89969fc78e17\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockComponent.js\":\"6d4c4204c28b3e5e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockCrumbs.js\":\"fea534e9aed0321a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockEditor.js\":\"24fc5003821a2122\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockLoadingPlaceholder.js\":\"ba7beacf20f23b9c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockProperties.js\":\"88b5efb3c9b4c977\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockSearchPicker.js\":\"df48e0a263f636f6\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ConfirmBulkDeleteDialog.js\":\"5ee1e4f7a825c92a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ConsentDialog.js\":\"611e3a74ef77da2e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/DividerHandle.js\":\"f2d732f3e1b6a918\",\"/knowledge-medium/pr-preview/pr-1987/src/components/DraftEditor.js\":\"6760bb91e907918e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/GutterPill.js\":\"a31318cf07034af7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/Header.js\":\"09fdc0fec250f460\",\"/knowledge-medium/pr-preview/pr-1987/src/components/LazyBlockComponent.js\":\"3ff660faa1d53b19\",\"/knowledge-medium/pr-preview/pr-1987/src/components/Login.js\":\"6ed0e824323b27b3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ZoomableSurface.js\":\"784ea35971a78784\",\"/knowledge-medium/pr-preview/pr-1987/src/components/editModeKeepalive.js\":\"e0a2b7bc3e67ebf0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyDisplay/PropertyDisplayScope.js\":\"085dba00af1b6cf8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f04e05172e2ef81d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/RefPropertyEditor.js\":\"94cb372cc0351cca\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/RefTargetTypePicker.js\":\"4540dca19ff57a7b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/SelectPropertyEditor.js\":\"54cd9c218df4cfa5\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/TypesPropertyEditor.js\":\"daf22b4ff8f2b931\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/defaults.js\":\"a986d71246a4e208\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/kernelValuePresets.js\":\"88e3ba1fe109dcfa\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/selectablePresets.js\":\"2be407d226ac00bf\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/typesPropertyUi.js\":\"a97754cae739df74\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/AddPropertyForm.js\":\"cb672728ec35dd5f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/PropertyPicker.js\":\"b9cbd9f8b6882905\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/PropertyRow.js\":\"c0a3e75ef990ac5a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/Rows.js\":\"db077fa73129adbd\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/actions.js\":\"a565265c711d47f1\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/declarationOnly.js\":\"7250714c39c6362f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/layout.js\":\"fbb6bb2e6e711b05\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/model.js\":\"920e7a754b879ee1\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/shapeUi.js\":\"6044546d0cd84ce5\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/shapes.js\":\"cdf1504dde48ca70\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/usePropertyEditingActivation.js\":\"66cfb7b292b86beb\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/visibility.js\":\"1de9bd3b9b0c164e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanelSections.js\":\"2a8634da35da2d84\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockEmbed.js\":\"95609f9fe75fb11e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockLink.js\":\"4b19d73b73554fca\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockRef.js\":\"0ca563fb4898945b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/CompactReferenceLink.js\":\"372797ed92a6b1c6\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/ReferenceLink.js\":\"9662581f76d379f9\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/cycleGuard.js\":\"0266429b569038e8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/cycleGuardContext.js\":\"0db3946afbdcb3ed\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/linkInteraction.js\":\"f8621b276b7a1963\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/referenceLayout.js\":\"d2870d2f4fe5cefb\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/useBlockRefAncestors.js\":\"36f905c653798ac4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockGutter.js\":\"8e3363136feea286\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockInfoDialog.js\":\"b1e01bfb032d4e6b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockReadText.js\":\"cc0a06673c1a61e2\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockTypeBlockRenderer.js\":\"217452181667d7b0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BulletHoverCard.js\":\"9fd6a6422df48386\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/CodeMirrorContentRenderer.js\":\"a2ff20506a965403\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"ee3af7dbbb0eb0a2\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/ColumnResizeHandles.js\":\"a6ba8b2229abc2c8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"81a95d470598a802\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/DefaultBlockRenderer.js\":\"43dcf181b97116f3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/LayoutRenderer.js\":\"c89e1d40fc613ff8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/MarkdownContentRenderer.js\":\"7906177ea7f5c445\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/MissingDataRenderer.js\":\"7b0f580a8596a55c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/PanelRenderer.js\":\"eb1ae990225dd2fa\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/PropertySchemaBlockRenderer.js\":\"8acd5514c9de1e62\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/TopLevelRenderer.js\":\"c1dbf7427dc2ee93\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/blockGutterMode.js\":\"47f320fc8283d815\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/blockTitleText.js\":\"4e52f6c3dea94c37\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/layoutRootContext.js\":\"f852e759f151349b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/typeChip/TypeChip.js\":\"a561798d9399a523\",\"/knowledge-medium/pr-preview/pr-1987/src/components/typeChip/chipStyle.js\":\"2aa072013513f786\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/anchored-floating.js\":\"01f70dfbd922d84a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/button.js\":\"38848ed0f9888a5e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/card.js\":\"122a25cdf0f97a27\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/checkbox.js\":\"2268b1b4c899fde1\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/collapsible.js\":\"d52c527ac8acf515\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/command.js\":\"0b128175886e9d28\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/context-menu.js\":\"52838bafba815a17\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/dialog.js\":\"3ef38411f4765757\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/dropdown-menu.js\":\"176498fb26442e92\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/floating-listbox.js\":\"e59644aa937736a4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/index.js\":\"c02d5d7ded7b1263\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/input.js\":\"82406bb25cf1b073\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/kbd.js\":\"6d5945f70e663034\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/label.js\":\"ecb1eefea4026511\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/textarea.js\":\"23674b4d5caf30b8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/useEditModeYieldKeepalive.js\":\"8594187989049743\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/BootFallback.js\":\"d6d44c82cd2198d8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/FocusedRowLazyMount.js\":\"21db1d7d41beed5e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/LazyViewportMount.js\":\"064cdf59440d8f46\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/LocalDbCorruptionFallback.js\":\"5916504fcdabb07b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/error.js\":\"b8b79593a2f2d5d3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/lazyMountRegistry.js\":\"da8b942f948a5d77\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/suspense.js\":\"a1285a39341d20a6\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/CreateWorkspaceDialog.js\":\"b83a201229102e5b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/PendingInvitations.js\":\"0df7026aaef57f73\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/SyncProgress.js\":\"fd2e7cd516257404\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/UnlockProgress.js\":\"516b97100cf16595\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceKeyGate.js\":\"eea696a6f244ec79\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSettingsDialog.js\":\"a927d98d41a82af4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSwitcher.js\":\"32a239940ae990f6\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSyncGate.js\":\"32866ccd7801e062\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/ConversionFlow.js\":\"13501d7a2cb6248c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/ConversionFlowHost.js\":\"268eef0c3c28fc12\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/EncryptionSection.js\":\"ed0b628c8b3df176\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/attachmentPrompts.js\":\"95fed12a6c5202ad\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/bundleFolderPrompts.js\":\"7ba0a2b95cbe14f0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/conversionFlowDeps.js\":\"32e6026185ac6266\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/conversionFlowStore.js\":\"77d45cfed383318f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/flowUi.js\":\"21df3534b3fe6440\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/useConversionRun.js\":\"00505e1c0b88c2af\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/keyUi.js\":\"b457fdcde0679c42\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/useCloseOnKeyLoss.js\":\"d2146aa504700bde\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/useCloseOnServerE2ee.js\":\"de059f001f681fab\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/workspaceUnlocked.js\":\"03b472e50333132b\",\"/knowledge-medium/pr-preview/pr-1987/src/context/backgroundSubtree.js\":\"0fbecd1ab27402ec\",\"/knowledge-medium/pr-preview/pr-1987/src/context/block.js\":\"c1d79b5391cc33f4\",\"/knowledge-medium/pr-preview/pr-1987/src/context/layoutWsContext.js\":\"841750ac318c0b18\",\"/knowledge-medium/pr-preview/pr-1987/src/context/propertyDisplay.js\":\"a2db9b503e8bbf78\",\"/knowledge-medium/pr-preview/pr-1987/src/context/repo.js\":\"aaf1a56d28a47d82\",\"/knowledge-medium/pr-preview/pr-1987/src/data/aliasClaim.js\":\"c9c45db9738f2fab\",\"/knowledge-medium/pr-preview/pr-1987/src/data/aliasSeatNamespace.js\":\"ef5a4eb2b1f917a3\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/blockData.js\":\"8a61fe7f1b172141\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/blockType.js\":\"b12d1ad3515e05ee\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/changeScope.js\":\"25106715dc9a411a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/codecs.js\":\"67fad3e88116435f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/derivedData.js\":\"2a14dc1cc19ce02c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/errors.js\":\"9788b52fb9531152\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/events.js\":\"8ec299004fc14d9d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/handle.js\":\"02cb4c36167dd6ae\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/index.js\":\"c520debe2af91079\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/mutator.js\":\"f0d5a98cc5a9e933\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/processor.js\":\"d0f3aad29408eaa5\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/propertySchema.js\":\"4858ce2a887e910c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/query.js\":\"74eb6b303659f294\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/sameTxProcessor.js\":\"6bd34e0539da44be\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/schema.js\":\"02cb4c36167dd6ae\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/tx.js\":\"02cb4c36167dd6ae\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/typedBlockQuery.js\":\"6dc633864c3de927\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/user.js\":\"ffdbce39630c3386\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/valuePresetCore.js\":\"93aac30b86bfe883\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/valuePresets.js\":\"01d1b2056d2d5603\",\"/knowledge-medium/pr-preview/pr-1987/src/data/attachmentCleanerIOVerb.js\":\"34e58ec806c42165\",\"/knowledge-medium/pr-preview/pr-1987/src/data/block.js\":\"df7fdf76c0f65b4b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockCache.js\":\"8c177826a04f829c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockId.js\":\"498de8de208defac\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockLiveness.js\":\"37d0d97c341f0230\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockMerge.js\":\"dcfcfd3ac2b8a0c1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockSchema.js\":\"66640c7955c190fd\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockTypeLookup.js\":\"0a5c52c3ebdd2c45\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockTypes.js\":\"64d3eb834f56655a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/childrenView.js\":\"de20507db4b4fccc\",\"/knowledge-medium/pr-preview/pr-1987/src/data/clientContext.js\":\"012bbcac1f86215a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/dbFileSiblings.js\":\"383e24626bc48ba2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/definitionSeeds.js\":\"784464f5db9c5301\",\"/knowledge-medium/pr-preview/pr-1987/src/data/derivedIds.js\":\"b9c2a189c43e37ef\",\"/knowledge-medium/pr-preview/pr-1987/src/data/drawnSubtree.js\":\"c66701566ac577c2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/facetBridge.js\":\"251339f68879adc9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/facets.js\":\"6402c6b68e30a1cf\",\"/knowledge-medium/pr-preview/pr-1987/src/data/globalState.js\":\"65c0f5ec5517c0a8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/aliasClaimRederiveProcessor.js\":\"8d2dd7d03b3229b9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/ancestorBatch.js\":\"0a6e4d044be3fd20\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/blockTypeTypeifyProcessor.js\":\"d13aa4a1c73afedd\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/clientSchema.js\":\"5c87566124780d15\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/commitPipeline.js\":\"07759c43240eb157\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/devAssertions.js\":\"ee07c740059ff4fa\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/firstSync.js\":\"620c9c777dd9ccf9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/freshInitialLoad.js\":\"29bee0253c0c8530\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/graphBackfillClaim.js\":\"979e4ade8b246e86\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/handleStore.js\":\"3743cb481a41781d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/idleMarkerJobs.js\":\"f678285ea1955616\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/initialDownload.js\":\"484e85e0e4714242\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/initializeClientDatabase.js\":\"a4a87adfbe7e7885\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/jsonCanonical.js\":\"35fdd20a0ad1a9ef\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelInvalidation.js\":\"10740b45ac5a9dac\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelProcessors.js\":\"35c7e3b789a5c036\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelQueries.js\":\"d85bfa6b3a9efa1e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/mergeTypeMembershipProcessor.js\":\"1575b8e9f0af0ba9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/normalizeReferencesProcessor.js\":\"3166facbe2397f77\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/poolInstrumentation.js\":\"dfacce5d27a9fbe4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/processorRunner.js\":\"a4408f7c0356f886\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyCellBackfill.js\":\"4eb9883b9bd38864\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyChildMint.js\":\"e9f1968d09e68f80\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyChildrenProcessor.js\":\"86f29d359deef540\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3c97c16ba11e925b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyDefinitionSynthesis.js\":\"37735a2ecc6e22ea\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyKeyScan.js\":\"2b7b41b75630a58d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertySchemaResolution.js\":\"1b22a3e4cf7bcfd9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyValueEdits.js\":\"36a9738e60419ce4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/raiseProtocol.js\":\"f496a6a1dd641cd3\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/readBatch.js\":\"6709bf181a07507d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/readerCatchUp.js\":\"4c4015039672c8d1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/refProjection.js\":\"d0ee0a834ccbe28a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/referenceTargetLookups.js\":\"52c5d0a9fd3db881\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/referenceTargetProcessor.js\":\"1111d22da366344c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/replayMerge.js\":\"f58b99000cc9062a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/sqlBinds.js\":\"5b3d8c529bb8aeef\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"c397d6376d06c270\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/arrivalProcessors.js\":\"8b247bea4c1265dd\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/invalidate.js\":\"336e6118b2ef914b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/materialize.js\":\"13c3b995041ad167\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/observer.js\":\"d765ffb611332d72\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/reconcile.js\":\"c28ef318f9d53f1b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/timingMetrics.js\":\"030521891a83b830\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/treeQueries.js\":\"ae04e8fc43810b5b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/txEngine.js\":\"73dad29374012c14\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/txSnapshots.js\":\"c280b709c15e34a2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/typedBlockQuery.js\":\"b6d3da7eb686f971\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/undoManager.js\":\"8adb5f4c82677dcf\",\"/knowledge-medium/pr-preview/pr-1987/src/data/invalidation.js\":\"6dbc9821b25fd54e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelDataExtension.js\":\"2ecdfb3170fbb08a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelPage.js\":\"4d6bd81dc250b4a4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelValuePresetCores.js\":\"b7edcb74a57d52c7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbCorruptionSignal.js\":\"a8185c91e9e7667b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbStorage.js\":\"92a9558df6450b95\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbVfs.js\":\"b44a96a3f0e9d98c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localSchema.js\":\"aae3b966697996bf\",\"/knowledge-medium/pr-preview/pr-1987/src/data/maintenance.js\":\"f723e7f636c0d55e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/mergeProperties.js\":\"cf2214457d900f3f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/metricsConsoleHook.js\":\"2e07adf1bcb53e66\",\"/knowledge-medium/pr-preview/pr-1987/src/data/migrationsPage.js\":\"97884bf2d3a09d7b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/mutators.js\":\"1d990f0a795d2871\",\"/knowledge-medium/pr-preview/pr-1987/src/data/orderKey.js\":\"a871a20d9e921fe5\",\"/knowledge-medium/pr-preview/pr-1987/src/data/orderKeyPlacement.js\":\"2ed83c9fd848aa36\",\"/knowledge-medium/pr-preview/pr-1987/src/data/outlineSurface.js\":\"3b52256352159786\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pendingEditorContent.js\":\"c6f3720da3cec08b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pendingUploadsSql.js\":\"3b3c816113cf7453\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pluginStateExtensions.js\":\"2e3e122f9fc7b0e2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/powerSyncLogger.js\":\"6044cfb772b5b2f7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/projectorRuntime.js\":\"77337dc950e26dd0\",\"/knowledge-medium/pr-preview/pr-1987/src/data/properties.js\":\"f5396280a119d127\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertiesPage.js\":\"64d2ad97e1bbac1b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyChildren.js\":\"af9e6cc010138a60\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionFanout.js\":\"7d3e0226d0c3a392\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionMetadata.js\":\"09e2135da589f8b8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionRegistry.js\":\"dd454538ed9dbc1b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDisplayMode.js\":\"76f780f84da03197\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyRowCreation.js\":\"f0873eb6f7712c1c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertySchemaCreation.js\":\"3641b36cac3f7aef\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertySeeds.js\":\"1c114064c3e95570\",\"/knowledge-medium/pr-preview/pr-1987/src/data/recentsPage.js\":\"c3df3cbf653a59d4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/refTargetComparableProperty.js\":\"f25d17a934cbdc2e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/referenceBlock.js\":\"17007e22444ad96d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/rejectedUploads.js\":\"1786a15904369ff2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/releasePowerSyncConnection.js\":\"4b7550f51466cb61\",\"/knowledge-medium/pr-preview/pr-1987/src/data/repo.js\":\"924bb9483afaf0f1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/repoProvider.js\":\"48fdca2dea0ec681\",\"/knowledge-medium/pr-preview/pr-1987/src/data/rowProperty.js\":\"9b82f9358dbc1673\",\"/knowledge-medium/pr-preview/pr-1987/src/data/searchFilter.js\":\"154a07f8e440964a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/seedIdentityLedger.js\":\"55e296cd0c19a0cb\",\"/knowledge-medium/pr-preview/pr-1987/src/data/stateBlocks.js\":\"b2410689bc50377e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/structuralEditPolicy.js\":\"8a87343df78b0cf4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/structuralInsert.js\":\"70d2a215189acd78\",\"/knowledge-medium/pr-preview/pr-1987/src/data/subtreeDelete.js\":\"beae53280c5c876a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncStreamLock.js\":\"1f94f91f45b80ce2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncedTableSqlRecognizer.js\":\"0d53adf1f0080486\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncedTableWriteGuard.js\":\"df7fb7fba6a5ef12\",\"/knowledge-medium/pr-preview/pr-1987/src/data/targets.js\":\"d0b204f91cc7021d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeColors.js\":\"79241e57611fbe70\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeDefinitionMetadata.js\":\"115b78a222106e8f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeDefinitionRegistry.js\":\"30d406803ae0d6d0\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeExtraction.js\":\"50455994f614d35c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeInitialValues.js\":\"034c51d0b83ad236\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typePropertyGroups.js\":\"274efe9181cf42f0\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeSeeds.js\":\"ff3947f15771ef86\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeTagger.js\":\"69a988e242189251\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typedRecords.js\":\"7432315b43631434\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typesPage.js\":\"d83260eb4e84aa2a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userPrefs.js\":\"da5eee2e92a21d64\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userSchemasService.js\":\"33e84a29fb183f14\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userTypesService.js\":\"459a6b3a37918f27\",\"/knowledge-medium/pr-preview/pr-1987/src/data/valuePresetRegistry.js\":\"d941995aa2f34442\",\"/knowledge-medium/pr-preview/pr-1987/src/data/visibleChildren.js\":\"0e5682262f258a6f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceConversion.js\":\"17e9a8d29d62452d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceFirstSync.js\":\"4d6ba5095a48e956\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceIdNamespace.js\":\"1a79553e575ccc14\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceSchema.js\":\"dc0c14908dbd53bc\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaces.js\":\"4e33018990e8e09a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/writeAheadLog.js\":\"c0e3a7e05e7b36bc\",\"/knowledge-medium/pr-preview/pr-1987/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/BlockPasteShellDecorator.js\":\"63956d2d9b8d5ea9\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/atTrigger.js\":\"0560e37564ee629f\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/autocomplete.js\":\"acf87592215ffd88\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/codeMirrorExtensions.js\":\"a370fd964b25fb19\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/contentFlush.js\":\"b3daa7cd567977a2\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/defaultInteractions.js\":\"30d20035de663fe4\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/editSettleSignal.js\":\"b3d0577f48861bd5\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/insertImage.js\":\"3c2ba3cca3d94ccf\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/referenceCompletionRange.js\":\"5f2f99afec91b83e\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/referenceTargetTypes.js\":\"9af60cd9e2e06a6b\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/syntaxContext.js\":\"b6bb7c70ba54e7a8\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/triggerMatch.js\":\"d1429fa9103fbed6\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/AppRuntimeProvider.js\":\"23c1bf05c546cb13\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/BlockFocusShellDecorator.js\":\"b3cda3825ae85377\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/ExtensionRenderBoundary.js\":\"f4c35f2f8f6d382d\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/PanelContentRecovery.js\":\"3695bee5ad5e3e7d\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/apiCatalog.js\":\"602b896372422a12\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/appRuntimeController.js\":\"8cf5c50b1c431e28\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/approveExtensionHere.js\":\"a72d1422ead46933\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/armedCutAppMount.js\":\"842bec86dbf5c35d\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/batchableKeyedStore.js\":\"4ede83a174552b13\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/blockInteraction.js\":\"47fd009c8647195b\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/blockSelectionAction.js\":\"02728dae8804c391\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/buildApprovalRecord.js\":\"bb871eae758a4d89\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/compileExtensionModule.js\":\"e7fe471d1e44e76e\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/compiledModuleCache.js\":\"974889d50de47c06\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/confirmExtensionApproval.js\":\"cf6dff0d046402ab\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/continuousGestures.js\":\"83b40ecb2350ffff\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/core.js\":\"f85007a7ffa65356\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/defaultRenderers.js\":\"f8dbe16cedfc5630\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/definitionFanoutAppMount.js\":\"77b1c147be5eca5f\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dialogAppMount.js\":\"70c8cae50676f970\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dynamicExtensionSeeds.js\":\"3bccdbaade560965\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dynamicExtensions.js\":\"a4bae538e26c733d\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/exampleExtensions.js\":\"164f525876202bf3\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionApprovalStatus.js\":\"42a40399ea5cdf94\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionImportPolicy.js\":\"5bb10e3ebcf68e0d\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLoadErrorToast.js\":\"de83af6a09bb89a0\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLoadErrors.js\":\"bcd154fa27852f6b\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLookup.js\":\"cabe3417a2a3ea5c\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionToggles.js\":\"e9c09b9ab6030acf\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionUtilitiesCss.js\":\"b1febb569359be25\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/kernelPageDeletionGuard.js\":\"b67be36bac714d42\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/liveRuntime.js\":\"af1b601c97c97989\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/normalizeExtensionSource.js\":\"22cb13761fb59609\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/openExtensionsSettings.js\":\"53d5a4a2ec93572e\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/overridesCache.js\":\"4475270e6ddbac60\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/pluginIds.js\":\"358448b33dad8a55\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/processorRejectionToast.js\":\"ebf5805d978a1445\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/runtimeActions.js\":\"700199dc1de0e562\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/runtimeContext.js\":\"656b1e45570eeedf\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/staticAppExtensions.js\":\"3f19c0f4039ea446\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/staticDataExtensions.js\":\"3b521ccc2db6c9dc\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/toastAppMount.js\":\"3b527eb7eee4a003\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/transpileExtension.js\":\"6dec2816c2cd75c6\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/useOverrides.js\":\"5df479d5c3c38076\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/useShortcutSurfaceActivations.js\":\"ca97cbf3226329a2\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/discoverToggleTree.js\":\"20d3ab42fbda8dd4\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/facet.js\":\"3ef19ec3aec811ec\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/resolveAppRuntime.js\":\"86582f48228bb3d3\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/runtimeEvents.js\":\"980a17637ab28c09\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/togglable.js\":\"2458757b65d8bddb\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/variantFacet.js\":\"adaf3528a40d43bb\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/verbFacet.js\":\"ff3726136e8803d7\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/block.js\":\"126145f3ca10fdfb\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/focusedChild.js\":\"ea4676a91e845124\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/propertySchemas.js\":\"18d448204b2474dc\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/typeRegistry.js\":\"1c7c951e4378ad67\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useAncestorCrumbs.js\":\"61c7d14d0007c621\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useAutocompleteListbox.js\":\"8cac029b8927ff56\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useDebouncedSearch.js\":\"a446aa58c12766fe\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useDebouncedValue.js\":\"09d1915c4431a416\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useFacetValue.js\":\"150ad2bb9a8337c4\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useIsFocalRender.js\":\"459dbbf94a32d9a7\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useIsReadOnly.js\":\"15a0600fd0d6e2c9\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useMaterializeBacklog.js\":\"1ebfd5b427bd8255\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useMinuteClock.js\":\"08aa2168660ac33e\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/usePanelLayoutProjection.js\":\"a0a4fe709355f274\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/usePendingInvitations.js\":\"99664f089b62fd4d\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useRendererRegistry.js\":\"89e56df3c0630be0\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useRetainedFieldRows.js\":\"fe10e24867bee898\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useWorkspaces.js\":\"d99a04e54d8c65a8\",\"/knowledge-medium/pr-preview/pr-1987/src/lib/utils.js\":\"4a5967576bcd6e97\",\"/knowledge-medium/pr-preview/pr-1987/src/main.js\":\"16dd08bd3f86507e\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/MarkdownImage.js\":\"6c054497b7d9b935\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/blockSeparators.js\":\"e01618bbecd0e1dc\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/context.js\":\"43f9560549ddd1e3\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/defaultMarkdownExtension.js\":\"a4aa708df8481eba\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/extensions.js\":\"bf436069d61212ce\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/renderMarkdownHtml.js\":\"4f86c0b28941728b\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/sourceLines.js\":\"18c9958618412716\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/sourceSpan.js\":\"0aad0214574731b8\",\"/knowledge-medium/pr-preview/pr-1987/src/minimal-editor.js\":\"53fd4507475bf1b2\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/armedCut.js\":\"c5b761bbf1f4cfd5\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/captureMediaVerb.js\":\"8dcf2efc47dfb1f7\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/clipboard.js\":\"1b3e06b188d7699a\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/decision.js\":\"db3be51ba1265e8a\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/operations.js\":\"1fbc47b25b10be45\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/account-header/AccountHeaderItem.js\":\"61d2e8fc66958adc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/account-header/index.js\":\"95aa5c3a0ac3cf18\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0b75369ebaceee44\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/askAgent.js\":\"408aa4615d19aebf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/askedStore.js\":\"73eb79ac432bd088\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"439a40c0ac88ed28\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/chipState.js\":\"d96d863e9ac6a0cf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/dataExtension.js\":\"efda4a52e8619554\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/index.js\":\"62bb7c878754f843\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"12afd703def5c359\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/retryAgent.js\":\"aec01e27164baa5f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/schema.js\":\"b61d8987d0052a19\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/AgentTokensDialog.js\":\"3e1065ef665b5417\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/BridgePairingDialog.js\":\"f38869a6bc13dfa3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/addMedia.js\":\"f6ea0cd6daffab5f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/backlinks.js\":\"b831c907e0143e2f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/block.js\":\"f4c206726009bc30\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/context.js\":\"a95cf0149f6a1816\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/displayIds.js\":\"5c94c434aad46b35\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/index.js\":\"c121eae2c3771602\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/outline.js\":\"ecd659f13d9a7339\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/properties.js\":\"243ead85b0337a2f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/refs.js\":\"efc545cdf96746bd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"234ca0ad10f282b7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/search.js\":\"46a130c67f20a356\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/shared.js\":\"1dd5c519e47c770e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"614b909b788ef25f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/text.js\":\"3c0ec9d93d6a5472\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentWrites.js\":\"1120ec686fe435da\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/authoringCatalog.js\":\"fae31b5c43437471\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/blockRefTargets.js\":\"e65db11e63a14c7b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/bridge.js\":\"aca2fd9a7c450416\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/bridgeLoop.js\":\"0e7507fff20d1a62\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/changeHistory.js\":\"648b18f2bfb83115\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/commands.js\":\"a89f714a494423e4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/commentsCommands.js\":\"334d7088d098dc6e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dataExtension.js\":\"7d8b72e5f5949457\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dataModelGuide.js\":\"9933069c527efd27\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dayPropertyInputs.js\":\"32b76fb5bdd10eea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/describeRuntime.js\":\"ed267442932b206a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/extensionLint.js\":\"ca26f3301198aace\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/grainAudit.js\":\"c155ace1af379255\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/healthCommand.js\":\"af29e63ceec25342\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/index.js\":\"18df46a63e30178c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/presetIdentity.js\":\"361aedf3c8a93fd6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"d1747dd0d4f63ed9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/readMedia.js\":\"616650da77a1ac6f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/schema.js\":\"6df996e9657430c3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/serialization.js\":\"baedbce5cae7d548\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/targets.js\":\"7950963f050ad337\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/tokens.js\":\"470e5c789fc1fe38\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/watchEvents.js\":\"279c58139447f39a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/workspaceGuard.js\":\"570450b96932750f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/writeCommands.js\":\"1825eaa5128fa695\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/AliasCollisionToast.js\":\"6bbdb5f8c1ef784c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/DuplicateNameBanner.js\":\"d0e6320ce303d1a3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/collisionMerge.js\":\"0be263cf7013278f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/dataExtension.js\":\"e35007798f50d99c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/index.js\":\"f5d9a119a7032412\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/mergeCollisionAction.js\":\"91e8aac88ad9c0b4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/pageStyling.js\":\"b6049ece9e6d185c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/rejectionToast.js\":\"2a68096ef193b198\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/syncProcessor.js\":\"f5c70b96d6c52fa0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/actions.js\":\"9aa3471ec00f7b46\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/addComment.js\":\"47b724a379cfb7f9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/anchor.js\":\"0e2a1cb2bd805162\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/anchorState.js\":\"6ee24b2a29235857\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentCard.js\":\"9a54a44d50c25087\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentLinks.js\":\"3fcdee172f0915df\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentMoveActions.js\":\"579654411ec9a81b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentTargetPicker.js\":\"54a66f304d027d15\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/confirmThreadDeletion.js\":\"36f8b86f7f28c3fd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/container.js\":\"6bbba27749874c8f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/dataExtension.js\":\"ce98caeb552b4bc8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/deleteComment.js\":\"d57827e43298742e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/highlights.js\":\"3ae3d2ed7a927284\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/index.js\":\"c586bcc3d56bc3b3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/linkedCommentsPill.js\":\"a73200eaa5c89de0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/margin.js\":\"c74eb1bc564e563a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/marginAnchorLinks.js\":\"75490520ef6270ff\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/marginSchema.js\":\"a6e0adef1daa76e6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/newComment.js\":\"3024c96bf57bf6c5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/placement.js\":\"36cbbb7c17908e0c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/queries.js\":\"724de8c876571c0e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotePosition.js\":\"23e277f62c25c675\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotedIn.js\":\"6c221821c9750db1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotedRange.js\":\"844c1265c5bc5196\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/rangeRefs.js\":\"e1ab7733fa933e03\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readHighlights.js\":\"3f83f5683732d89b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readSelection.js\":\"28e7eb54044cc273\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readSelectionUi.js\":\"48b9733c0008ca47\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/reanchor.js\":\"2e87adb86e768f5d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/schema.js\":\"7b3b4ad672828023\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/scope.js\":\"70f17f590802590c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/scopeThreads.js\":\"b8f6db932c89f244\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/splitRetarget.js\":\"df76ff47927d3200\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/suggestionCard.js\":\"c3d8c01ad38ef067\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/suggestions.js\":\"4bdaaea73463c72e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/summaries.js\":\"7bfa477db3495759\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/summaryBatch.js\":\"451f5ac375dc83a0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/surface.js\":\"00adbee8f3719ba0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/threadNavigation.js\":\"121e66a43a423bca\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/threads.js\":\"7ab7e4cd1e1fc223\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/ui.js\":\"06118035d3d87279\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/uiStore.js\":\"7ddb9d797b9628d9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/appIntents.js\":\"5695b7bbd092c923\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/confirmSharedContent.js\":\"0706954cb277cb99\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/index.js\":\"e00654c703e1c187\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-update-prompt/index.js\":\"c0c708ea04bed3d9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-update-prompt/status.js\":\"62bb8879f420beeb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"2714cc81002ad763\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaBlockRenderer.js\":\"0ee67ddeb1231149\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaDownLaneReplicator.js\":\"41be8f60162afaf5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaUploadReconciler.js\":\"60d51caf2ddac1fa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetDownLane.js\":\"c32b2ff899963014\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetResolver.js\":\"d9ef73e9e95bec17\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetUpload.js\":\"29c3368e4bf661f6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/attachmentCleanerIO.js\":\"567f723c16fdf4bb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/supabaseAuditIO.js\":\"d4564e3e4f158a76\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/blobStore.js\":\"cad2feb455d80ac1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/browserMedia.js\":\"1d84134088857301\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/byteStore.js\":\"994bfebb2f3eb255\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/cleanerIO.js\":\"df546319fa69f452\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/cleanupAttachments.js\":\"4f008a63477c0e3a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/dataExtension.js\":\"b6a5722e3d41a460\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/downLane.js\":\"46ea75cb45c14c79\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/index.js\":\"46a7d51f16c7838e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/insertImageContribution.js\":\"b9921658d924dd89\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/laneArming.js\":\"99467a8798f4e8b3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/laneLock.js\":\"2e19c00e7df494d7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaBlock.js\":\"78b5dd6fdb1d2226\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaCapture.js\":\"e8104ad52933fbbe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaLanes.js\":\"8fb692257be7454a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaViewers.js\":\"4d4ce5d08e7eda3c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaViewersFacet.js\":\"deeecef3ff586519\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/pasteCapture.js\":\"a36c5ca4bafab3b7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/resolver.js\":\"c9983f03a0e86505\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/retryUploadsAction.js\":\"e89a3072167316bf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/storagePaths.js\":\"d068e10ed22e8c27\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadDrain.js\":\"2b66ab533538d7eb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadLaneStatus.js\":\"1b5140883a07722c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadReconcile.js\":\"f3b7d769962ba426\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadRecovery.js\":\"050398e7df651e90\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadStore.js\":\"6e569d93cf9b0c1f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/useAssetObjectUrl.js\":\"a798aa6e4a67e4c6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"92eee3b3f8a892a1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/BacklinksViewSection.js\":\"9ac655b721dedc86\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/facet.js\":\"35be5974dce46adb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/index.js\":\"5af0891997b5e1e2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/prop.js\":\"1f89666c8d1a334d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BacklinkFilters.js\":\"cffb68349d46ca60\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5a5b7614cdc5d20a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BlockEntry.js\":\"cf4e8826bab18a4e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/LinkedReferences.js\":\"b718b7cfaf6d0c50\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"aa285a296d9eeda2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/dailyNoteDefaults.js\":\"83670c52d99fe8d0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/dataExtension.js\":\"2cbb918d6390f4c4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/edgeExclusions.js\":\"3bf138102afbc048\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/filterProperty.js\":\"ee34b2adaf670229\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/index.js\":\"d598b1b3cce272d2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"36d5b70c1768a1c9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/applies.js\":\"9f680a64de6d3ca5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/countQuery.js\":\"8958b4e242b42092\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/expansionStore.js\":\"7dfe40935729023e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/index.js\":\"c60dc213b6f9659a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"aba9e7b6c64b9903\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/presentationInvalidation.js\":\"99cc120910ca2077\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/propertyEditorOverride.js\":\"99286e84a2a11873\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/propertyFilter.js\":\"1d29cb921cdfb532\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/query.js\":\"3f14c65df2c6d2c9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/resolveFilter.js\":\"6e224983f6e06848\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/sourceBatch.js\":\"5898a518533c0b42\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/sources.js\":\"72ce750e9ea6ace0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/useBacklinks.js\":\"0c81f56bfb69640d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"c4bf67ca26003626\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/BirthdayCelebration.js\":\"9d79bb8c64f8cfcc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/BirthdayOverlay.js\":\"4f58a839fe54b38b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/gate.js\":\"8f78d51dd888294a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/index.js\":\"b8025368f16139f1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/wolfTheme.js\":\"9113de00cda94273\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/BlockDragLayer.js\":\"d1ab3e4bcc962ba9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/dragController.js\":\"f664ff9c5309fe29\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/dropTarget.js\":\"917e1e11fb996e7c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/index.js\":\"7e5b86dee8cf16f8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/projection.js\":\"8ee2086227ba84c2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-info/BlockMetaCard.js\":\"9f5871df165005a6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-info/index.js\":\"1fab397a5cb75b48\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/AddTagDialog.js\":\"83e885fe8f1b2b99\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"95d85b224f6b28df\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/TagNameIssueHint.js\":\"fc8cc00f7cf14216\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/addTagAction.js\":\"0f6fe64e704106d6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/appendTag.js\":\"551fbc4dd3a0a9db\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/config.js\":\"4a2efd1ce482804c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/dataExtension.js\":\"16d3742bf625d135\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/index.js\":\"2cbddd73aa3bc7d1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/propertyEditorOverride.js\":\"5256a1735096eb2c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/BreadcrumbList.js\":\"13510e435f51e7eb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"9d35f3e8783a30d9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5ddbeb67fbc37fde\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"eb2c699a9bea8b56\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"1cc140c5e47f1eb2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/index.js\":\"373a16d218a40533\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"28c2f52d8a806840\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/CharacterCountItem.js\":\"502c3dbd01f2124e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/ProfilePropertyEditor.js\":\"907c45bfb39885f3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/actions.js\":\"275f09415435c4db\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/blockType.js\":\"2a9872b4790bade4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/charCount.js\":\"f2e31cc53dcabd1f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/dataExtension.js\":\"6c15d2b5105993d3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/index.js\":\"a56ff5378c295bd6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/profiles.js\":\"c60fa3e876ebd5f5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/properties.js\":\"9c108e4428927d1f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/subtree.js\":\"e8aa7c3b42850376\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/textCounts.js\":\"cb9b73445973fe6c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/colemak-keybindings/index.js\":\"fc0926eb83ec1323\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/CommandPalette.js\":\"9f7e2efcf660b1c8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/HeaderItem.js\":\"fb5eff721df16e37\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/context.js\":\"2685058263dff4df\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/index.js\":\"9336e631f9980c08\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/selection.js\":\"72e4ec35a72e8bd6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/toggleStore.js\":\"6ef022ff25c939cb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/useCommandPaletteActions.js\":\"e41f87abea1d6936\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/ContributorBadges.js\":\"48675f98d22feb90\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/ProfilePicture.js\":\"090f2b994d2c5f8f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/author.js\":\"89ab6a1f9dbd09ca\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/codeMirrorExtensions.js\":\"0fa67dee5e8660e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/dataExtension.js\":\"f4fecdafc3de9c3e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/index.js\":\"d11fdf778fca8767\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/mentionAutocomplete.js\":\"c88537ed602b26cf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/processor.js\":\"382d6cfd21ef5f81\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/profiles.js\":\"92f6365ab055c352\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/queries.js\":\"d007a4805c240f93\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/schema.js\":\"4a9e74687ec4d750\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/useCommentAuthor.js\":\"2d755306f8e54ac8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"d63e4f0082cf979c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0d7b2a24fc1a8758\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/index.js\":\"a5955114b3eb3562\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"ea7983bdb761861c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"576a1f4af796cf9c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/CalendarGrid.js\":\"796961d84ca4d139\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DailyNotePicker.js\":\"1474a4796b5ccbda\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"9f150d377d39f20e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateNavDecorator.js\":\"047c399ad88c36f8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateScrubOverlay.js\":\"431e4894e5f77e11\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DayPropertyControl.js\":\"638cb21bf6055538\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DayValueReferenceControl.js\":\"08e5c4d824741596\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/HeaderItem.js\":\"999b85f5cf359dbe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/ReschedulePicker.js\":\"a362d0ff61032ad9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/SpreadDatesDialog.js\":\"a08fb57ec4ecdc4c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/actions.js\":\"c10ab5e3ef6da9cb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/blockDateAdapter.js\":\"c287d41f318ae07a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/calendar.js\":\"2b6c8a6cd487c9e4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dailyNotes.js\":\"e4b4f39659466a3e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dataExtension.js\":\"1ed3360c394fea94\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubActions.js\":\"b748b5fa4f8f4b70\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubGesture.js\":\"8a4cbedf77844b8f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubGestureActions.js\":\"402dd6a78484ab52\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubRecognizer.js\":\"301dc7ed7eb8991e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dayProperty.js\":\"0272dedaf09a0731\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"8bd941e1b22aa48d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/deletionGuard.js\":\"1aa4fed3aa642aec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dueQuery.js\":\"f3cb7314bf998425\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/index.js\":\"d1454776fc962332\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/landing.js\":\"eaa5b7475ac2b83d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/localSchema.js\":\"1b2bae6f69e03ee9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/referenceDateAdapter.js\":\"e3e7db02b69946e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/rescheduleAction.js\":\"a6c618d6719bce0c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/schema.js\":\"d4ff7610f814980b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/spreadBlockDates.js\":\"2e6b95ac5f0657c9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/spreadDatesAction.js\":\"8ca2383fe75aac46\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/today.js\":\"3fdbc2670e35a459\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"19be1b740f78b109\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"60a8c2b575a2ae0f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/audit.js\":\"685b52bff56e1af7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/auditAction.js\":\"f6a4a99b2fb4513e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/auditRanges.js\":\"2fbd69d555f1537f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/diagnosticsSource.js\":\"9d7989bcd4fcf373\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/divergenceScan.js\":\"fb4f664cc679e795\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/index.js\":\"96271614d19eff1e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/propertyChildrenChecks.js\":\"69ef142a504d2979\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/referencesMirror.js\":\"d107407620ad653d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/rowJson.js\":\"cca4e962a4663de2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/schedule.js\":\"622a5773dfe9f9b0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/store.js\":\"5c7f3e3892744f03\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/action.js\":\"67adf93814d1fa57\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/index.js\":\"912bccb579564a88\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/plugin.js\":\"4ae2ddba40a5eda8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"c35f034eb90af3bb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/actions.js\":\"9e7f527d5d19d1cd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/changeMarker.js\":\"2f813c3677ed0e7d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/diagnostics.js\":\"293a2847c1d28593\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/fileSystemAccess.js\":\"33b765e2bee3d486\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/filenames.js\":\"1bd64abe8a2bc31a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/index.js\":\"eb23b4e63f64c63e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/mirror.js\":\"075ee3e031a34470\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/runLock.js\":\"ab7a00ee3afca33d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/runtimeHealth.js\":\"6768a91d589c42a4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/schedule.js\":\"51d827614c0dc142\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/store.js\":\"d60a7a72a4bbff47\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/default-themes/index.js\":\"69eb3fafa0e4c7f0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/default-themes/themes.js\":\"93908ffd3c8149e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/diagnostics/facet.js\":\"30ed669cdec719e9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/diagnostics/useDiagnostics.js\":\"3c14e4a20517d158\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/dismissals.js\":\"f9b2073cb9fcaf94\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/index.js\":\"8ee8fa9be628cc70\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/status.js\":\"a5047ba60007591c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/store.js\":\"2e60df6549b78d15\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c53ea4d2b7c504db\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/ExtensionsSettings.js\":\"142c8012817f139c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/actions.js\":\"e48f1d5571e2972e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/config.js\":\"2accb32e24233724\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/dataExtension.js\":\"5c3cf4ab5bf26cb9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/effect.js\":\"58021d3b4cbf2d95\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/index.js\":\"f52285c7522919ec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e171f1a71f4fe191\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/useToggleTree.js\":\"e99f6f154623b7db\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/ExtractTypeDialog.js\":\"723d4a295c8fe324\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"2421f482e2a16d7d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/PropertyShapePicker.js\":\"ed4f9ed89a6b7b5c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/action.js\":\"a97ac21e79d52abd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/index.js\":\"14f5e4b8cb39f35a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/FindReplaceDialog.js\":\"eb26a4b1acc1d148\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/HeaderItem.js\":\"efbc3a030ef2fed8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/dataExtension.js\":\"da0842f4c188aee2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/index.js\":\"9f3e7767d584cb3f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/search.js\":\"5c14a5ad1d9bbd59\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/toggleStore.js\":\"13280da3c3e05768\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/LocationPropertyEditor.js\":\"d02517538eb6d569\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/MapView.js\":\"fe482609c05034f1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/blockTypes.js\":\"c1d7d66d662259a5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/codeMirrorExtensions.js\":\"5c758fb28da65002\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/createOrFindPlace.js\":\"5dfeaf90003c0bb1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/currentLocation.js\":\"d4c46e7950797a38\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/dataExtension.js\":\"ddf8d284cff46643\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/geoContentDecorator.js\":\"c5805fb098c0305b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/googlePlacesClient.js\":\"52855a5545646c6b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/index.js\":\"28e2b888cde82910\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/locationsPage.js\":\"f2c0fa2b262bcb73\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/mapViewport.js\":\"f939cbdc457e3d26\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/pickCurrentLocation.js\":\"313aa86e10742ab4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/placeAutocomplete.js\":\"cd08ee85e63d5b39\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/placeNameCollision.js\":\"de82f84759224fe4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/properties.js\":\"5920003fda854c56\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/propertyEditorOverrides.js\":\"acf4582fa54f422a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/query.js\":\"a6edad3305641447\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/usePlaceSearch.js\":\"299940d2f8854354\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5bc572793fd5cd5f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"0f4b5520af5b91ea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"a8579909f069f76a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/config.js\":\"0496eee3bd2dcf07\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/dataExtension.js\":\"8aaa9b6aed3f4e46\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/facet.js\":\"a440f02ef014be51\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/grouping.js\":\"9ea753e93de04722\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/index.js\":\"5b8db50711a9f2a1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e0351b43fd1a846b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/query.js\":\"8728dedef26db0ff\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/resolveConfig.js\":\"39789c359765b56c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"a8530daa84d875ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"e1e48ceca18bb0cf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/HtmlDocumentContent.js\":\"c4ace3736978ed85\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/HtmlFrame.js\":\"5870572020b6cb9d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/actions.js\":\"68f093767d22a1ee\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/blockType.js\":\"570e8a17455528a7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/confirmRunScripts.js\":\"dca0530e01ba5cc5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/dataExtension.js\":\"2798cd5dfacc3543\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameAnnotations.js\":\"e464592929e0adf6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameDocument.js\":\"4b53bcddd51ec87e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameTheme.js\":\"187b2d081291138a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/index.js\":\"cd5079d664125ae3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/scriptConsent.js\":\"f820171947cf1473\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/sourceMap.js\":\"aaf27c72bab5f158\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/useDocumentScripts.js\":\"abe1d64904472c74\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/index.js\":\"4f41443252f70507\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/record.js\":\"4fe743bbbd8756d6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/recordStore.js\":\"a710cdfb2cc7d43d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/responsiveness.js\":\"ea6cb353116575bf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/schedule.js\":\"b086d5fd99892cf7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/sessionContext.js\":\"78ae0f25deb072b3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"f993edae958549f7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"e2e81cc10931e80b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/actions.js\":\"7777a4a364f76b39\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/config.js\":\"d3c78c657812142a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/dataExtension.js\":\"1f8a51aa19d90c66\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/effect.js\":\"5a4475f253246dd9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/index.js\":\"6006a51d33b97b6e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/keyCapture.js\":\"2c3fb761064ac9bc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/overrideStore.js\":\"0d379bd8b51a5f40\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"673c7aea2ba3216f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/HeaderItem.js\":\"635de138d902cd0b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/LeftSidebar.js\":\"d18a50712050d666\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/actions.js\":\"eb3f1b446a99de9e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/facet.js\":\"9d571aa514f3b854\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/index.js\":\"e835d2f2b7c6e2bd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/shortcuts.js\":\"1f3cca2f1670a47d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/toggleStore.js\":\"820d1256005b70e1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/MergePicker.js\":\"723ea5686e0bf63e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/index.js\":\"349db817a441ddcf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/mergeAction.js\":\"c80824dc6e31ee74\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/strategy.js\":\"bdcce10857b52a9c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/Button.js\":\"e5a9e69a6218a2b8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"1793c47d32f21487\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/defaultItems.js\":\"845329d3eb01b963\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/facet.js\":\"9d21c21f7b5d5df2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/index.js\":\"27f89cb93e9c0463\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"2cc2624d62c90c08\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/actions.js\":\"d7035cf4ac104a09\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e338a6a8ebb6f158\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c66086a7cc663922\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/index.js\":\"c3d1774fdc2884cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/MoveDestinationPicker.js\":\"000022105234fff8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/blockSubtreeMembership.js\":\"4dce11123f1702f2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/contextMenuItem.js\":\"1f5220d45646e64a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/index.js\":\"7bd905a47e5bdea0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/moveAction.js\":\"a0cd515250e77c6f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/moveBlocks.js\":\"45915bcc97d921c0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/selectionAfterMove.js\":\"4d5c85f0ed183617\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/TutorialBanner.js\":\"22bd4d010ee6ebec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/action.js\":\"3909dbcb58702531\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/bannerDismissal.js\":\"9b5ca59006f92887\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/documents/cheatSheet.js\":\"965238ac0056b80f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/index.js\":\"46a00bf189127853\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/keys.js\":\"35d4fd9812a7ab95\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/landing.js\":\"3ba2f234ad3e2fce\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/outline.js\":\"bd251fffc3b77be1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/seed.js\":\"82b2dc6bc20e08dd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/PerfTrendDialog.js\":\"454ff0b8f6c4ca63\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/analyze.js\":\"578b7a517396e711\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/diagnosticsSource.js\":\"21513335680234a4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/index.js\":\"5b524a7963eeff8e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/load.js\":\"07ca3261076ca3d8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/monitorRun.js\":\"d2084afec2d300e2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/schedule.js\":\"5bab643106608288\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/series.js\":\"ed70990580e101e6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/store.js\":\"06049d5d19bc89ed\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/trendAction.js\":\"05d4a0abfe10a9c8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/verdict.js\":\"42a6a77efa726e9c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/clickToEditAction.js\":\"2cf04d28172ed495\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/index.js\":\"3ec502e195941c50\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/interactions.js\":\"f4dcd9f0c6502199\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"f3c007ef06a73caf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/MigrationGate.js\":\"134bc84cfb65a5c2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/MigrationGateDialog.js\":\"ef905fe9829bd517\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/action.js\":\"f6d1f47f8ff56ff6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/index.js\":\"30b46b9ba6400e75\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/localRunMessage.js\":\"5adaca1caed54915\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/plugin.js\":\"1c6641ef63b0b36a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/progressReport.js\":\"58a5ae297d517228\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/sweepProgress.js\":\"76fa188c8d063285\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/FieldRowRenderer.js\":\"ff0d734ad698e67f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/ValueRowRenderer.js\":\"7a51fb8c1802faed\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/actions.js\":\"dea3f9adcf9b2f45\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/autocomplete.js\":\"04df221e27b7bbfc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/fieldRow.js\":\"77f2868a0e8511b6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/index.js\":\"1bad9e2e2de17e05\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/referenceWarning.js\":\"048640444d468302\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/valueAutocomplete.js\":\"b77a82ce090e9b8b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/valueSchema.js\":\"5e11cf419fb4acbe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/HeaderItem.js\":\"25f57173b5c8a57e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/QuickFind.js\":\"75f3cea22998ce7e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/index.js\":\"ae5400a22fbb0103\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/recents.js\":\"b96992e2cbe7256f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/resultItems.js\":\"626f4ee21f12bf2c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/selection.js\":\"bdd60de1d5148bc6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/toggleStore.js\":\"4f5f44ce2d2b66dc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/HeaderItem.js\":\"c4cc4fcc3d585f06\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/RecentsPageBlockRenderer.js\":\"e8050066020ae645\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/grouping.js\":\"a51cd3d06218bab0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/index.js\":\"7c24825352993aef\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/target.js\":\"46f8c12b8d6a228a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/codeMirrorExtensions.js\":\"d0cc58962e2e131a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/contentPrefill.js\":\"559eb6d55131ea95\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/dataExtension.js\":\"41f4c8d59c72010a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/index.js\":\"2c7c70bb392ef991\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"fd932d7e6be1f02e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/invalidation.js\":\"5c853c1aa06ca273\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/localSchema.js\":\"0a4cdc2722b31e5c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/blockrefs/index.js\":\"9f302432de3d7b87\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"af2be69398db2c9b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/index.js\":\"46a06075210f940a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/referenceNode.js\":\"d6c33c31c178c776\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/remark-reference-occurrences.js\":\"4cc27375510cfbc6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f14d9f82ae442605\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/index.js\":\"323c65196728becf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"639e37b378b951ff\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"84ac5ff7b8289710\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/mergeRetargetProcessor.js\":\"81626a4a91aabced\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/parseFence.js\":\"a46989e9cb25912c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referenceParser.js\":\"f46d0bdd1b6b257c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referenceProjection.js\":\"8eb6bd917f64c840\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referencesProcessor.js\":\"2d5863d9f4ff9e6c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/renameProcessor.js\":\"4c2a98310518f7ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/spanReplacement.js\":\"7eb717d7b4246ee3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/htmlToOutline.js\":\"f82e9a1e454a6a21\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/index.js\":\"6bb201b505fe8a0d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/normalizeClipboardDom.js\":\"d1a411c9864ddebb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/pasteDecision.js\":\"c77bca95fd05458e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/action.js\":\"7f7c0bded1617389\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/blockIds.js\":\"f542358a40b7e9ab\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/content.js\":\"131beb01cc594705\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/effect.js\":\"5a5a342e50bb12e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/ids.js\":\"6a0d9952e2b632f5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/import.js\":\"9fbe0aa26331ef02\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/index.js\":\"5cb6dcccd0ef296a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/plan.js\":\"3b206cc7c73e8ace\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/plugin.js\":\"7774d7ea13f2096c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/promotion.js\":\"1a9da4babbe0209b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/properties.js\":\"217c1c9610ce9d43\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/references.js\":\"bf08a5fe14c79261\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/report.js\":\"2904003fa565b087\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/roamMemo.js\":\"669f5a43cb22966f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/runtime.js\":\"26e05449f7264785\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/schemaReconciliation.js\":\"4a057d9392978c29\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/srsMarkers.js\":\"997a25a68a9a43f8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/todo.js\":\"c5d54e73786d8d02\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/typeCandidates.js\":\"d5a2f491d538fc4f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/types.js\":\"9ce72024e887d9a3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/search-health/index.js\":\"26d5bac8102bffa9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/search-health/store.js\":\"893b081d59261101\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/HeaderItem.js\":\"4cd081e921f65707\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"5626034a78e00cce\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/index.js\":\"21c7643b9a00e6ef\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/model.js\":\"62d86877a1f064c7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/toggleStore.js\":\"6373a57f454f7173\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/useKeyInspector.js\":\"41b7f24d4fdab716\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"842eb40d08fd5105\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/ShellDecorator.js\":\"92b095647a94f04f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/actions.js\":\"aeaf5820b1bf6219\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/exclusionsFacet.js\":\"6c4e8f3384c4ddaa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/index.js\":\"e25036b833f2766a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/shell.js\":\"332024d73294b40a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/surface.js\":\"3eff3add058e3de6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/walker.js\":\"4164a77c53b5ae8d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/RescheduleToast.js\":\"0575ee2fdc964262\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/dataExtension.js\":\"390095d9e6f94fb9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/index.js\":\"b1bd8a3558cdefd5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/indicator.js\":\"16e4d5a315a7d457\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/moveSrsState.js\":\"0c154a00cda1a325\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f982da017b739546\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/scheduler.js\":\"1daaea2330220c34\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/schema.js\":\"f4228204f69dcebf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"9ec477d561acdbf0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/srsClipboard.js\":\"6929aa29374e32d6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"9061497dc7d18da3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a7dc1d7206b08ad1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/DeckPicker.js\":\"3b0ff4936b47cb67\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewControls.js\":\"ebbc4d610d4d6ab4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4e2c1d4e357b4fde\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewSession.js\":\"ae88c325237953a3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/actions.js\":\"353510d071585fe3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/archive.js\":\"ac138f7906f2eb4a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/dataExtension.js\":\"cb5adb13650b028c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/deck.js\":\"41deeb0521bb6dad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/dueQuery.js\":\"fb8bb5e298096a96\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/gradeDecision.js\":\"b092bc4a3d050983\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/index.js\":\"2754d735d44a20d4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/keyHints.js\":\"c418ba46fe1dc4ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/reviewCardLayout.js\":\"2d1e23c2f4a5407b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/reviewProgress.js\":\"3c8def5d33225abc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/schema.js\":\"581e073e3d9984ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/useDueCards.js\":\"31acec2596257bec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/startup-metrics/index.js\":\"fc423209d283da88\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/startup-metrics/record.js\":\"24b555f7a324fa53\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/index.js\":\"32bafe5f59810fdb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/persistenceStatus.js\":\"9f257c5ca3d31660\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/requestAction.js\":\"b805eba7dfac1e56\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/TypeChipsDecorator.js\":\"3d08ff910e52a96c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/codeMirrorExtensions.js\":\"f156b7a0147f0b63\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/index.js\":\"a2132103c9c2c83b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/typeAutocomplete.js\":\"b3784fecb6a5db8f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"c62d57025a07b021\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/actions.js\":\"58e04081ed827bdc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/anchor.js\":\"ca35153885c7c11c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/events.js\":\"fc927af4e37f13fc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/gestureActions.js\":\"ec99922098687890\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/index.js\":\"53f61f8fdb2cd25d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ca11e28c600a2854\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/collect.js\":\"8e61990af88cc3cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/index.js\":\"ecf51a86454f6d43\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/record.js\":\"60e269654100e8ea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/RejectionDialog.js\":\"1a2b4c8c2cf527aa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/SystemStatusHeaderItem.js\":\"de7dd60823741c6b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/index.js\":\"86213fee972666d5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/model.js\":\"2ddb66f7a8ac6521\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/queueCounts.js\":\"44a028f1da610dab\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/rejectedHelpers.js\":\"eceba32bedcbf6ee\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/rematerializeAction.js\":\"684d2f8276143db2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/useHysteresis.js\":\"438980182166e15c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/ColumnHeaders.js\":\"1923fffa1112cb1b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/QueryUi.js\":\"9b37cb231b28ef96\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/TableLayout.js\":\"5ada3beca17654da\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/actions.js\":\"8f64c955ee23b2c2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/cellEdits.js\":\"22dea4174c5220b2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/childrenViews.js\":\"4d2b88ac2d23175d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/columns.js\":\"654ace5563c63006\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/controller.js\":\"386def1ae7f624a1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/convert.js\":\"b31c2f9b9f9fdec4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/dataExtension.js\":\"0f4c764cb351dbe4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/index.js\":\"9c9ae1b50306da3c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/keys.js\":\"c82505f9d4bb4a95\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/model.js\":\"4bd3b7376f69b5e4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/QueryText.js\":\"47d46187d0811f47\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/backfill.js\":\"f84cc6a3fb7ce47b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/completion.js\":\"3684273b81494b7e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/format.js\":\"c2f9f4d88705b851\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/parse.js\":\"0ffa2a9164c0bf4e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/queryValue.js\":\"a88cdd26f9cc0320\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/registrations.js\":\"4ead9f6efe7fb081\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/source.js\":\"ac23799b9da034d4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/registry.js\":\"347e5d5cf404f242\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/rowGutter.js\":\"23ba8af326bb4965\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/rowVerbs.js\":\"99545d38b60588fe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/schema.js\":\"c18f5e52e2dbc826\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/sort.js\":\"7e7d4178be1f85d4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/effect.js\":\"5da356db32233b92\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/index.js\":\"40629ead5d0f6db0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/theme.js\":\"9ac68cf34c59d64b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/actions.js\":\"4cc7e0f873c0ee06\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/dataExtension.js\":\"4188ac1738043489\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/index.js\":\"a4b7f7349dcd3cff\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/schema.js\":\"69ff562cc93a9ef6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/TouchSelectionLayer.js\":\"cb4b2192f4e2bf2d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/actions.js\":\"0640db252d452a4b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/defaultItems.js\":\"0f37786645041aeb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/facet.js\":\"3bb7a7198955f676\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/holdRecognizer.js\":\"2d1426a235b1bead\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/index.js\":\"b21fce5f6ee93b9a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/UpdateIndicator.js\":\"fe9f4d5ada3751e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/index.js\":\"926559706efd7744\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/loadTimes.js\":\"84d77e9a2597b994\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoNotesRenderer.js\":\"42021d35ea8719d3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoPlayerRenderer.js\":\"a26e59aee3395da1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoTimeStamp.js\":\"2065c72affcc001c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/actions.js\":\"3078160b72d1581c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/index.js\":\"90f16ebbe7d49cb7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/markdown.js\":\"391085881660331f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/notes.js\":\"efcac3e848cd013e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/registry.js\":\"94e4b72e7df3ca7e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/remark-timestamps.js\":\"fa2a666ea7ead38d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/view.js\":\"d1b0ad12efce024d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/LinkHints.js\":\"129148f351b4f7b8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/index.js\":\"b1d33f2751146eb4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/model.js\":\"69f5308702caaf20\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/settings.js\":\"c2526d5495922755\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/actions.js\":\"3ad18108d81d99a8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/index.js\":\"b91d8b7882d59036\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/interactions.js\":\"a3b28cf959916d19\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/workspace-header/index.js\":\"4637252c458beaff\",\"/knowledge-medium/pr-preview/pr-1987/src/registerServiceWorker.js\":\"c4cfb0d72059f14b\",\"/knowledge-medium/pr-preview/pr-1987/src/requestPersistentStorage.js\":\"ef8fb166962240aa\",\"/knowledge-medium/pr-preview/pr-1987/src/services/authRequestDeadline.js\":\"ce1bd3e94fe488db\",\"/knowledge-medium/pr-preview/pr-1987/src/services/authStorage.js\":\"e1122656a50a4e7c\",\"/knowledge-medium/pr-preview/pr-1987/src/services/powersync.js\":\"14b3ef14d64a98c2\",\"/knowledge-medium/pr-preview/pr-1987/src/services/supabase.js\":\"c9973d7d0b408c75\",\"/knowledge-medium/pr-preview/pr-1987/src/services/uploadErrorClassifier.js\":\"fcf10c9a03ad17a9\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/ActiveContexts.js\":\"f180825d2fea9888\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/HotkeyReconciler.js\":\"7e50f782d9603a00\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/WipeLocalDataDialog.js\":\"f7487dc488774f96\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionDispatch.js\":\"f7d817df2b6d5f65\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionKeyHints.js\":\"b067e6f9699c4ea5\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionRefItems.js\":\"3010f3d5b056bac8\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/applyKeybindingOverrides.js\":\"c6d982edd1722b25\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/blockActions.js\":\"70f642d7816cdf48\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/blockMergeGesture.js\":\"437b818b47911087\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/canonicalizeChord.js\":\"06f94aeb21212a58\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/defaultContexts.js\":\"f94825f7fea0c9dd\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/defaultShortcuts.js\":\"07ada348f9f386b8\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/effectiveActions.js\":\"25623ff638bb4177\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/formatChord.js\":\"53a8b17f2544fed9\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/gestureAction.js\":\"760258ebfc3f3876\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/gestureBinding.js\":\"663aaf31515a5c76\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/holdRegistry.js\":\"712ceae981b46c06\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/keybindingConflicts.js\":\"09a9b4ec1d7af636\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/keybindingOverrides.js\":\"a74e9bf7a19227b8\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/pointerAction.js\":\"22ce8c9405bed56e\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/resolve.js\":\"b9301ee15f261f98\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/runAction.js\":\"a4566a391df52b60\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/sequenceMatcher.js\":\"7ff7250ed6970c10\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/types.js\":\"b6cbb4ea8d33da69\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/useActionContext.js\":\"9ac7de42736db066\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/useActionDiscovery.js\":\"eb80644ab52d6cdb\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/utils.js\":\"d5af39b1ed50b881\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/bootStore.js\":\"4ac6f3ec67e4d047\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/previewDatabases.js\":\"69baa7fc8e5d865d\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/byteTransform.js\":\"e47fc398214c1064\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/attachmentCleaner.js\":\"f13aa21142faa119\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/attachmentParts.js\":\"2b522ffdd6178014\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/bundleParts.js\":\"7cf03a2fc02e87ef\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/bundleRecord.js\":\"3ba1d8fc72936ad9\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/manifest.js\":\"aadf9762b99165b7\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/takeBundle.js\":\"5c8b04c126928b48\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/verifyBundle.js\":\"15ae8ecad115a550\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/cleaningStage.js\":\"5917b60c3c0b984b\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionKey.js\":\"c817a873668ad747\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionServer.js\":\"bf9264a317f18faf\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/flip.js\":\"fa1d0dfb9959a3c3\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/flipAttempts.js\":\"87aed7d1ca59b63e\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/pages.js\":\"171c38a9d225c4de\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/preflight.js\":\"3c8257aee6e8ec39\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/reseal.js\":\"3461515549b1906a\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/runConversion.js\":\"4a277e14bb796a44\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/runLock.js\":\"2895d05db329e3b9\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/sealing.js\":\"55461d8118794448\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/sealingStage.js\":\"3029ccd74338a855\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/stage.js\":\"18735954ddfdddaa\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/verifyReseal.js\":\"6b3bea2a60fba1f9\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/aad.js\":\"49b49dc2309b2706\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/aead.js\":\"a9267113ac5da2ce\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/base32.js\":\"ca7e6bd2e342eb5d\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/base64url.js\":\"d20ae906ce6ea34f\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/binaryEnvelope.js\":\"48cf930568f99897\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/byteAead.js\":\"e90c08625d785c29\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/canary.js\":\"5678536f2b73016c\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/contentHash.js\":\"e7251b9890b88b6f\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/contentKey.js\":\"e7d9f7ad380fa06e\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/derivedIdNamespace.js\":\"ebd5b66f13211599\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/envelope.js\":\"1fc84d9561d98f05\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/hex.js\":\"e0ffe2ef57c125f1\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/sha256Hex.js\":\"f53d5a47d359a939\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/workspaceKey.js\":\"d68f2346a6370e16\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/conversionState.js\":\"56312298a7c442b2\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b37bee643ce3a675\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/pastedKey.js\":\"b20a1eb1323b7bb0\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"577abf1fac6692e0\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/upgradeWorkspacePin.js\":\"ad94456d795ded5a\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/keyStore.js\":\"99f676b628bb87ee\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/mintWorkspaceKey.js\":\"2c2b154c27bd4ba6\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/modePin.js\":\"97ddc72568d3daa8\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/openWorkspaceKeys.js\":\"079176979becc506\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/resolveWorkspaceEntry.js\":\"4b321a70ad7b8c9a\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/resolver.js\":\"00a350933149e51a\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/workspaceAccess.js\":\"b26f12a1e23a0d35\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/transform.js\":\"4902e48f103d0d94\",\"/knowledge-medium/pr-preview/pr-1987/src/themeBootDefaults.js\":\"bb3776ec5817e9f4\",\"/knowledge-medium/pr-preview/pr-1987/src/types.js\":\"f8bb91ab55ff772f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/ClientLocalSettings.js\":\"cdff4217ed80029c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/abortableSleep.js\":\"a99f944d37fc8a07\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/array.js\":\"550b3bf83f73d6a2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/backlinkAutocomplete.js\":\"a60e6c73fd9ec2ea\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/blockCrumbs.js\":\"13cd72c0aacdb4c3\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/blockrefAutocomplete.js\":\"b29180bee14da148\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/cadencedIdleJob.js\":\"bdeeee04dd12699a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/callbackSet.js\":\"0a802ad9494c0abe\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/clientId.js\":\"ce5f8e7205a98854\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/codemirror.js\":\"5656e171422a9449\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/codemirrorCompletion.js\":\"c11babfc2dcda55e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/copy.js\":\"6b265e2804271230\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dailyPage.js\":\"e726fa77a2972abe\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dbForensics.js\":\"b6c0f789f65f60e2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dbForensicsHooks.js\":\"14ffba98237c1409\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/deleteBlockThroughUi.js\":\"6aec7c3d1aaf0aa6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dialogs.js\":\"3c21f51b9d24eb41\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dom.js\":\"ddb47aa50d846e94\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/downloadBlob.js\":\"cac8bb3d3a952ab3\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/drawnWalk.js\":\"6592d4b7e865ee7a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/exportSqliteDb.js\":\"6e06e9c842598635\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fileSystemAccess.js\":\"a199af44b9d2be15\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/flipSlide.js\":\"5a05fff1baa7bab2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fnv1a.js\":\"1cee34dc2b63cc66\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/formatBytes.js\":\"7108628e8120dff3\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fuzzyRank.js\":\"6269fc47f9c950a7\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/idbKeyedStore.js\":\"36c2d23e188b9b28\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/idleCallbackPolyfill.js\":\"9dc7ea872423268d\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/keyboardAwareScroll.js\":\"bf4841e614c913e8\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/keyboardViewport.js\":\"60f21783f4ed4400\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/lastWorkspace.js\":\"66f87505badc647c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutColumns.js\":\"366b769b3d895c36\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutSessionDom.js\":\"081285e0b4509f11\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutSessionId.js\":\"a6e70e795e2f956e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/linkClickGestures.js\":\"6d565e3200bcc38b\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/linkTargetAutocomplete.js\":\"81e57697f4397166\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/localDbCorruption.js\":\"dab27b22a4b1f5ed\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/localDbRecovery.js\":\"afe24ba6a80ffeed\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/markdownParser.js\":\"fe0ccc798a032466\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/memoize.js\":\"9b04e3c685f74860\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/nameFieldCommit.js\":\"de95eb9007df602a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/nameList.js\":\"8a263cbc88cf11bf\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/navigation.js\":\"b0ba815f7cdad8bb\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/omnilinerNamespace.js\":\"1d6ed0eab787f3d8\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/opfsPageScan.js\":\"9339a73a2d0090eb\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelClearance.js\":\"89c9c3f1f3429b14\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelHistory.js\":\"81cab7ae20aa5c08\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelLanes.js\":\"fb3f1dc920b452d0\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelLayoutProjection.js\":\"c06b0fdb9f5e17fd\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelScrollAnchor.js\":\"e56cc059030dde1f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelUrlFlags.js\":\"3de41fdc2f94c935\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/platform.js\":\"25170eec4541840f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/pluralize.js\":\"e46a672bcc54a25c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyCreation.js\":\"d9f2158c49a53270\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyNavigation.js\":\"ff0bf8f4127d3979\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyValueContext.js\":\"6317d67245858feb\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/react.js\":\"b2e3006c7144e91c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/relativeDate.js\":\"c7b82f0ce696936a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/relativeTime.js\":\"c082ba004db53f0f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/renderScope.js\":\"f2ff0bd9df011ce6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/resolvedThenable.js\":\"c0e7e3974403bd06\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/routing.js\":\"c91ba72c52b303e2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/safeMode.js\":\"a28c6d4a1297c232\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/scheduleIdle.js\":\"eeae34bdc30422a8\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/screenWakeLock.js\":\"1b635e6e1ea4f3ab\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/selection.js\":\"4ce071f4c56423d4\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/softKeyboardGrab.js\":\"d5cd5c2511834cea\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/startupTimeline.js\":\"8e08b636bda5f9c7\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/state.js\":\"e9643aef2621a5eb\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/string.js\":\"3c0c12579db4636d\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/surfaceZoom.js\":\"723052490ee9f9be\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/time.js\":\"a48c6d7960775809\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/toast.js\":\"d04382d079cf358c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/toggleStore.js\":\"89614938705fb467\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/untilStopped.js\":\"62b4f972999b1821\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/userActivity.js\":\"60ea5f5b9c2e5066\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/viewTransition.js\":\"e81bb5b23801ecd5\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/viewport.js\":\"265e72df8fb55ffc\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/webLock.js\":\"300bbd7c7c1c1aab\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/workspaceRecovery.js\":\"f3b1c0c1f799475a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/workspaceSnapshotStore.js\":\"a3b75c11f985214a\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-compiler-runtime.js\":\"6ee8916b3bb7c841\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-client.js\":\"17da777b417dc21e\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-server-edge.js\":\"0a807fadf06c7583\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-server.js\":\"643422f489ebed59\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-static-edge.js\":\"9bf067d0a30842f3\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-static.js\":\"b8e124073894b249\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-test-utils.js\":\"82edc21b0981a73f\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom.js\":\"e281eaa025b0d2da\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-jsx-runtime.js\":\"e235540c3c049b06\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react.js\":\"3db71cdfb3c35ecb\",\"/knowledge-medium/pr-preview/pr-1987/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1987/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1987/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "3b806df401ca-4755d1b1",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/\":\"cb11e4222862c32f\",\"/knowledge-medium/pr-preview/pr-1987/index.html\":\"cb11e4222862c32f\",\"/knowledge-medium/pr-preview/pr-1987/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1987/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1987/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1987/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1987/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-1987/assets/FacadeVFS-CgbQnN93.js\":\"ff4bee1252560344\",\"/knowledge-medium/pr-preview/pr-1987/assets/OPFSCoopSyncVFS-B_QKJ6wL.js\":\"cea3405516648da5\",\"/knowledge-medium/pr-preview/pr-1987/assets/OPFSWriteAheadVFS-JSpYEJYP.js\":\"261bfa9f6b3e3024\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-BJXSZyc1.js\":\"e19205c06fccc8f6\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-async-BffP3XN_.js\":\"8b54645e04162a2f\",\"/knowledge-medium/pr-preview/pr-1987/assets/worker-C9slDogv.js\":\"ea0e1a2166e000b4\",\"/knowledge-medium/pr-preview/pr-1987/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1987/chunks/app-bjy5p_YK.js\":\"65074bb2f49da291\",\"/knowledge-medium/pr-preview/pr-1987/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1987/index.js\":\"2c89885ea2940764\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1987/assets/AccessHandlePoolVFS-BOtpMF6X.js\":\"86903a5d628a5d16\",\"/knowledge-medium/pr-preview/pr-1987/assets/IDBBatchAtomicVFS-DMjZNiLC.js\":\"f20d14467790c7d2\",\"/knowledge-medium/pr-preview/pr-1987/assets/MemoryVFS-CmctubJD.js\":\"e513d9e6d7b7e994\",\"/knowledge-medium/pr-preview/pr-1987/assets/SimpleOpfsFileSystem-BirkTspu.js\":\"e94eda7070fc8614\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-BOUTJOFz.js\":\"ac915544f2c9ab91\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-async-bdj5n03e.js\":\"5b77550da80e7239\",\"/knowledge-medium/pr-preview/pr-1987/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1987/chunks/AccessHandlePoolVFS-BRock3Kx.js\":\"0d657baa1a9548c9\",\"/knowledge-medium/pr-preview/pr-1987/chunks/FacadeVFS-Y00whZQO.js\":\"19e3ce339fbd2e76\",\"/knowledge-medium/pr-preview/pr-1987/chunks/IDBBatchAtomicVFS-KZcFbHk0.js\":\"8adc12dd7a6e27b6\",\"/knowledge-medium/pr-preview/pr-1987/chunks/MemoryVFS-BboUgabz.js\":\"50d986ed51e87402\",\"/knowledge-medium/pr-preview/pr-1987/chunks/OPFSCoopSyncVFS-Dnl_CrB4.js\":\"fba1b8a0c30099c4\",\"/knowledge-medium/pr-preview/pr-1987/chunks/OPFSWriteAheadVFS-p7omcIzk.js\":\"c5bac02d326ae281\",\"/knowledge-medium/pr-preview/pr-1987/chunks/Preview-DVEhFxu1.js\":\"64cc04bbfc3aed2c\",\"/knowledge-medium/pr-preview/pr-1987/chunks/SimpleOpfsFileSystem-C5NzjVs4.js\":\"cb58a2b078aea33a\",\"/knowledge-medium/pr-preview/pr-1987/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1987/chunks/card-EbwXqHoX.js\":\"d72d2959e3a68e26\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-CbkaJSN_.js\":\"840307977be35ecf\",\"/knowledge-medium/pr-preview/pr-1987/chunks/freezeExtensionImports-CZLUVfEK.js\":\"5c6353ba0e8fdff1\",\"/knowledge-medium/pr-preview/pr-1987/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1987/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1987/chunks/mc-wa-sqlite-CwSH3k4-.js\":\"aa2c4b35ebc7669e\",\"/knowledge-medium/pr-preview/pr-1987/chunks/mc-wa-sqlite-async-DAZn4Kql.js\":\"8572e7733b630050\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-5Zs6y6ma.js\":\"fdb3317194c95ef9\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-BjJpAJy4.js\":\"d2c383ce36461b19\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-C1_EBA70.js\":\"103677d333157ef0\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-CKQLriwk.js\":\"fa6ea5911f29a655\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-Da5cifgj.js\":\"e0cd165923b24d98\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-Dmoy12ei.js\":\"d1debe1840281157\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-MfRRK6qt.js\":\"f3ba2ccc8e10aa40\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server-legacy.browser.production-CuI18AHf.js\":\"175587c7429fe1c2\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server.browser.production-BdTRlMTY.js\":\"0187469f13e3a6be\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server.edge.production-CBgs_6bq.js\":\"28cf77174b1fdd1f\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-vh9gUXSs.js\":\"a00c1ef8ac7b06ed\",\"/knowledge-medium/pr-preview/pr-1987/chunks/server.browser--R1LpfMX.js\":\"7c54329e77ca6896\",\"/knowledge-medium/pr-preview/pr-1987/chunks/textarea-CUqZF0gh.js\":\"9a15024c76812738\",\"/knowledge-medium/pr-preview/pr-1987/chunks/ui-VIupKb5f.js\":\"85a2f89823be84fd\",\"/knowledge-medium/pr-preview/pr-1987/chunks/wa-sqlite-DFaeuuFn.js\":\"d5115caf3261c03c\",\"/knowledge-medium/pr-preview/pr-1987/chunks/wa-sqlite-async-CPPxZzVN.js\":\"e5a730993b6fb588\",\"/knowledge-medium/pr-preview/pr-1987/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1987/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-1987/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1987/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1987/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1987/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1987/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1987/src/App.js\":\"c3cd35c937c0b50f\",\"/knowledge-medium/pr-preview/pr-1987/src/appUpdate.js\":\"4ab825faa9089266\",\"/knowledge-medium/pr-preview/pr-1987/src/appVersion.js\":\"6d637b3d7bf2f4c2\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/initialLayout.js\":\"2372c12e7676c828\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/openWorkspaceData.js\":\"2a91f46efdc92045\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/resolveWorkspace.js\":\"a960eaf75c7c5191\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/workspaceBootstrap.js\":\"756853cec0ab74d3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockComponent.js\":\"ae3cd411362e1e18\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockCrumbs.js\":\"c1a1ae1ff8477fbd\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockEditor.js\":\"6f2698984bfc32cb\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockLoadingPlaceholder.js\":\"f9e3f6c34a83fd46\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockProperties.js\":\"ec841230efd7d6aa\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockSearchPicker.js\":\"4c9c78ab6af11230\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ConfirmBulkDeleteDialog.js\":\"4637d6f449d12557\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ConsentDialog.js\":\"cfca7b6320378f26\",\"/knowledge-medium/pr-preview/pr-1987/src/components/DividerHandle.js\":\"3abe7aad2f665da2\",\"/knowledge-medium/pr-preview/pr-1987/src/components/DraftEditor.js\":\"164dafa149b0b2c7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/GutterPill.js\":\"4cae36d9ac7d58f4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/Header.js\":\"bd54b520a8334eae\",\"/knowledge-medium/pr-preview/pr-1987/src/components/LazyBlockComponent.js\":\"c44769d4274c61ad\",\"/knowledge-medium/pr-preview/pr-1987/src/components/Login.js\":\"12f8f9afcef14949\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ZoomableSurface.js\":\"0bd5a96f0e2c9d12\",\"/knowledge-medium/pr-preview/pr-1987/src/components/editModeKeepalive.js\":\"53bacefceb10a718\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyDisplay/PropertyDisplayScope.js\":\"f963e9941c32daa4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"4e9f93e78ed73163\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/RefPropertyEditor.js\":\"6274a02e9cf3b9b9\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/RefTargetTypePicker.js\":\"08c79d924681ff2a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/SelectPropertyEditor.js\":\"3528617ba0ef2ea1\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/TypesPropertyEditor.js\":\"c66a63e297a69ef7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/defaults.js\":\"2a4c8d7ea91e552a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/kernelValuePresets.js\":\"45167dd855c2b8b2\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/selectablePresets.js\":\"e133c20b8dd4deb3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/typesPropertyUi.js\":\"9c1d200c2d7413f5\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/AddPropertyForm.js\":\"69ab12004c9f0a13\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/PropertyPicker.js\":\"29721d058f848537\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/PropertyRow.js\":\"4f17857c154fffdf\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/Rows.js\":\"51435877e9267d16\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/actions.js\":\"14551e15bd8e9f72\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/declarationOnly.js\":\"efad042a53e37a4d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/layout.js\":\"8811ec14c39c2ead\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/model.js\":\"f42556924030b57b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/shapeUi.js\":\"0a759d08b510e142\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/shapes.js\":\"8d929fe127519373\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/usePropertyEditingActivation.js\":\"d3496cd03752e29e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/visibility.js\":\"3b4151b4d92d278d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanelSections.js\":\"fb6036cee7d532b3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockEmbed.js\":\"af1e2241ce2b9aeb\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockLink.js\":\"15bbe2c7150bbfef\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockRef.js\":\"41ba7a8917e2c997\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/CompactReferenceLink.js\":\"3b27852a540a4149\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/ReferenceLink.js\":\"ed5d9a1d50479c28\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/cycleGuard.js\":\"3698c905376af701\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/cycleGuardContext.js\":\"b1b4409cfc1411f9\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/linkInteraction.js\":\"978534cfefdc00e5\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/referenceLayout.js\":\"562ea1833a558ba0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/useBlockRefAncestors.js\":\"61d5e456e57663ae\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockGutter.js\":\"4cc67685a0d71694\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockInfoDialog.js\":\"56aebbee447c2ccc\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockReadText.js\":\"b9c626c044548680\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockTypeBlockRenderer.js\":\"179a3fccad5a58b3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BulletHoverCard.js\":\"1f8dd01b7a10bdc7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/CodeMirrorContentRenderer.js\":\"492c79d294aa4897\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"84c51f4a8cccad1c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/ColumnResizeHandles.js\":\"cfde64b68d00cc0d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"31a43295d5956a64\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/DefaultBlockRenderer.js\":\"5c0ee49840f433d8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/LayoutRenderer.js\":\"a908821319b7b39b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/MarkdownContentRenderer.js\":\"ec5fb0ba1d178ccd\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/MissingDataRenderer.js\":\"5a702e49c5f33767\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/PanelRenderer.js\":\"9d744fb7c5ea70ba\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/PropertySchemaBlockRenderer.js\":\"8f8b2fc29047e107\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/TopLevelRenderer.js\":\"2318fbec0b6d3197\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/blockGutterMode.js\":\"4f55d2418baf01ed\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/blockTitleText.js\":\"1a9a08086b95f49b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/layoutRootContext.js\":\"cb88d35bbd5cc971\",\"/knowledge-medium/pr-preview/pr-1987/src/components/typeChip/TypeChip.js\":\"04c794f10566c800\",\"/knowledge-medium/pr-preview/pr-1987/src/components/typeChip/chipStyle.js\":\"ffad9fed70fb9785\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/anchored-floating.js\":\"f19fd721e1d3b63d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/button.js\":\"a55ba4ede4412202\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/card.js\":\"2e4a890a039ae2e7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/checkbox.js\":\"e10c5e99a2fe64ac\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/collapsible.js\":\"f1b3c0ee623054dd\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/command.js\":\"514f0d26ccd7e32b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/context-menu.js\":\"0f0a094bb7637045\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/dialog.js\":\"01e65d4b7402aa5e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/dropdown-menu.js\":\"ac92cb09e3913d47\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/floating-listbox.js\":\"e1d5f941abecbe79\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/index.js\":\"86a41e291c7b7155\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/input.js\":\"cfd881fd3f1bbd6d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/kbd.js\":\"2b33563f263c771c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/label.js\":\"f97b5f42092bdd9a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/textarea.js\":\"f5e0ff20578f7a80\",\"/knowledge-medium/pr-preview/pr-1987/src/components/useEditModeYieldKeepalive.js\":\"52b9e00b607ca29f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/BootFallback.js\":\"50e2e009613d5cf0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/FocusedRowLazyMount.js\":\"da5c6b6f6888bbb2\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/LazyViewportMount.js\":\"930d7202c4d3789e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/LocalDbCorruptionFallback.js\":\"7dc1a5d11100dbf4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/error.js\":\"8172df2c0410ac6c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/lazyMountRegistry.js\":\"6087b00386b1e619\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/suspense.js\":\"ef0a21156b19c638\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/CreateWorkspaceDialog.js\":\"00f87cc9edd44eb0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/PendingInvitations.js\":\"16b84e86a2cc0720\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/SyncProgress.js\":\"9f8f20489a9d78b9\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/UnlockProgress.js\":\"d6346cd4697a2ee8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceKeyGate.js\":\"e019e87aec463937\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSettingsDialog.js\":\"6d6d69e1af0c99b3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSwitcher.js\":\"31b02f72187cb536\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSyncGate.js\":\"76261711be01e833\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/ConversionFlow.js\":\"74f8cc6891229706\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/ConversionFlowHost.js\":\"ed127ce3a4555cef\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/EncryptionSection.js\":\"06d291b1378eba13\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/attachmentPrompts.js\":\"fb9065a0ade10bb1\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/bundleFolderPrompts.js\":\"6375b8d2835efd04\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/conversionFlowDeps.js\":\"00ab09f14ea39b5d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/conversionFlowStore.js\":\"dda9d6940957add1\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/flowUi.js\":\"908fefdb7d6be631\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/useConversionRun.js\":\"659d0015384fd426\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/keyUi.js\":\"388b78b4e35582ca\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/useCloseOnKeyLoss.js\":\"1dcd2ffdee3304b4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/useCloseOnServerE2ee.js\":\"fd0e3a5ba3b334e2\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/workspaceUnlocked.js\":\"5a5df3137186aa62\",\"/knowledge-medium/pr-preview/pr-1987/src/context/backgroundSubtree.js\":\"8ade55bf4ea4bfa9\",\"/knowledge-medium/pr-preview/pr-1987/src/context/block.js\":\"affe8e3c31dfff57\",\"/knowledge-medium/pr-preview/pr-1987/src/context/layoutWsContext.js\":\"3ff9a46e3b920bd5\",\"/knowledge-medium/pr-preview/pr-1987/src/context/propertyDisplay.js\":\"7a9a62aca6196680\",\"/knowledge-medium/pr-preview/pr-1987/src/context/repo.js\":\"1e9d033651aa8e9e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/aliasClaim.js\":\"1873c5e08a6f4f9a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/aliasSeatNamespace.js\":\"2564b94a31826c43\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/blockData.js\":\"80d00b6c458f5349\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/blockType.js\":\"2284a317be568a81\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/changeScope.js\":\"2e7cbb545a907818\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/codecs.js\":\"d9ec4c047f1aac7b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/derivedData.js\":\"faed104e844694dd\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/errors.js\":\"0ecbabc4a2e4c04d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/events.js\":\"9af056df75b8d802\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/handle.js\":\"d264f393d6fa201c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/index.js\":\"8d08b2fed7f23c66\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/mutator.js\":\"3cd1226ac76aba21\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/processor.js\":\"6b619593f753ccd3\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/propertySchema.js\":\"f76c9f68850ed4a3\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/query.js\":\"4fade5548e13a203\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/sameTxProcessor.js\":\"803774c83a52993a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/schema.js\":\"d264f393d6fa201c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/tx.js\":\"d264f393d6fa201c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/typedBlockQuery.js\":\"8978c30af9108272\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/user.js\":\"a5e039ae37f884c8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/valuePresetCore.js\":\"73cee4bf7b75c61b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/valuePresets.js\":\"62605b6e9fa0343d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/attachmentCleanerIOVerb.js\":\"02aeed57b5a19084\",\"/knowledge-medium/pr-preview/pr-1987/src/data/block.js\":\"70be8d9345618db0\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockCache.js\":\"dfaf02ff0a226688\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockId.js\":\"53821705f5dcca50\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockLiveness.js\":\"25132a94841cdadb\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockMerge.js\":\"faf73db3071b1302\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockSchema.js\":\"d2968b6e5aab7229\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockTypeLookup.js\":\"b926f431b59ce3cf\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockTypes.js\":\"c8dfa44087b7eaab\",\"/knowledge-medium/pr-preview/pr-1987/src/data/childrenView.js\":\"9ad2b68cd90b375a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/clientContext.js\":\"f246234804539172\",\"/knowledge-medium/pr-preview/pr-1987/src/data/dbFileSiblings.js\":\"8038b63bdab0c1ce\",\"/knowledge-medium/pr-preview/pr-1987/src/data/definitionSeeds.js\":\"831f01f9f1b5bfa6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/derivedIds.js\":\"1cd6a8e12825e281\",\"/knowledge-medium/pr-preview/pr-1987/src/data/drawnSubtree.js\":\"57b31b8e67fee144\",\"/knowledge-medium/pr-preview/pr-1987/src/data/facetBridge.js\":\"adc2a2225e3d410c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/facets.js\":\"071dca3c8cfa4d78\",\"/knowledge-medium/pr-preview/pr-1987/src/data/globalState.js\":\"c9fd32af134a8b62\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/aliasClaimRederiveProcessor.js\":\"615d0000c9f3d79f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/ancestorBatch.js\":\"11e81184f2ae002f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/blockTypeTypeifyProcessor.js\":\"a3a2382e26b15bc8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/clientSchema.js\":\"ef90de8ff838ae78\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/commitPipeline.js\":\"1255756d7607d77f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/devAssertions.js\":\"e86068fae0987ec9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/firstSync.js\":\"2f2ff8698e6cdfca\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/freshInitialLoad.js\":\"5851e902bfee8ab1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/graphBackfillClaim.js\":\"ea4a78b9e34b958c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/handleStore.js\":\"20ecf3e8ce89496a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/idleMarkerJobs.js\":\"752cbebfc4ac7761\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/initialDownload.js\":\"bdd2430e9ad0d391\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/initializeClientDatabase.js\":\"d153ee38624ea70b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/jsonCanonical.js\":\"c6c2c446db652bb0\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelInvalidation.js\":\"d57a1b0f684899fc\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelProcessors.js\":\"80bc81ece9be093e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelQueries.js\":\"68da99b9992f5e5d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/mergeTypeMembershipProcessor.js\":\"eb89f037b1a915e6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/normalizeReferencesProcessor.js\":\"57561948e5e3ec3c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/poolInstrumentation.js\":\"ccc713eada03c681\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/processorRunner.js\":\"efe1b0cd9a25f63e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyCellBackfill.js\":\"8af63d85b00170e6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyChildMint.js\":\"6032438a6cdd75f4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyChildrenProcessor.js\":\"e286eaa83d1a98d9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyDefinitionChangeProcessor.js\":\"f813ccf786433ea6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyDefinitionSynthesis.js\":\"4a49e183113d6871\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyKeyScan.js\":\"04b0be402776cde4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertySchemaResolution.js\":\"cbda97e1195d81b2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyValueEdits.js\":\"79df9ba5b94fc52d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/raiseProtocol.js\":\"bc8aabc1d6f577b7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/readBatch.js\":\"d8bf1bfe357b1b9f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/readerCatchUp.js\":\"2e7a9ffac5327092\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/refProjection.js\":\"5d31b92308956114\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/referenceTargetLookups.js\":\"a6b5ddc8911456d7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/referenceTargetProcessor.js\":\"1424af9befeb5492\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/replayMerge.js\":\"fc13c13312ab8337\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/sqlBinds.js\":\"d39ca14c860a6069\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e7bf491714418f75\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/arrivalProcessors.js\":\"91686296e49ff06f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/invalidate.js\":\"be741a6df94b0166\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/materialize.js\":\"51712cab41bf63c6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/observer.js\":\"4941683f10161e82\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/reconcile.js\":\"06a03f2f6cc1ee4d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/timingMetrics.js\":\"6d6f9f16c3dfe80b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/treeQueries.js\":\"2a58642241e07017\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/txEngine.js\":\"5420505c1825f0f3\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/txSnapshots.js\":\"f82c9112a1d6dbd5\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/typedBlockQuery.js\":\"163e1929cef266a6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/undoManager.js\":\"57fce834991db7d2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/invalidation.js\":\"bfadefc7fffeae20\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelDataExtension.js\":\"4e4020385b7b5289\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelPage.js\":\"05f925805d0431c3\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelValuePresetCores.js\":\"c633e740215fd9cd\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbCorruptionSignal.js\":\"a78aec39cfae1f53\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbStorage.js\":\"4ef8d93bc8996705\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbVfs.js\":\"b4544885a105a50b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localSchema.js\":\"2cdfdb9f5d63814d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/maintenance.js\":\"5238ebb6eb24393d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/mergeProperties.js\":\"c33676fd311ab727\",\"/knowledge-medium/pr-preview/pr-1987/src/data/metricsConsoleHook.js\":\"1a4f970f6d2e4600\",\"/knowledge-medium/pr-preview/pr-1987/src/data/migrationsPage.js\":\"d44fa84ccc222bb5\",\"/knowledge-medium/pr-preview/pr-1987/src/data/mutators.js\":\"0a32e7ee1b3e7061\",\"/knowledge-medium/pr-preview/pr-1987/src/data/orderKey.js\":\"c8c2827232f208b7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/orderKeyPlacement.js\":\"e58148ebab73a691\",\"/knowledge-medium/pr-preview/pr-1987/src/data/outlineSurface.js\":\"28fb7fe8fca5ebe9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pendingEditorContent.js\":\"72288566baaf5473\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pendingUploadsSql.js\":\"859e421f56130e08\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pluginStateExtensions.js\":\"a394168e36533ab8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/powerSyncLogger.js\":\"d9a13fd054994cb3\",\"/knowledge-medium/pr-preview/pr-1987/src/data/projectorRuntime.js\":\"e92c61d5c06e1e32\",\"/knowledge-medium/pr-preview/pr-1987/src/data/properties.js\":\"8d7ccac1f66ba555\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertiesPage.js\":\"aae921639f0dd41c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyChildren.js\":\"04f1da1429d114d8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionFanout.js\":\"d009a9b68cd9d271\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionMetadata.js\":\"08dcb0be5b446001\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionRegistry.js\":\"4b6a12ea1adfd972\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDisplayMode.js\":\"6e10d4d5063c31ab\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyRowCreation.js\":\"6ddf5a50130385aa\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertySchemaCreation.js\":\"1c7e64b9406272dc\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertySeeds.js\":\"6f7250a2bc0a40fb\",\"/knowledge-medium/pr-preview/pr-1987/src/data/recentsPage.js\":\"3a8e056c38256700\",\"/knowledge-medium/pr-preview/pr-1987/src/data/refTargetComparableProperty.js\":\"699eea6783be2873\",\"/knowledge-medium/pr-preview/pr-1987/src/data/referenceBlock.js\":\"64c84a370b339400\",\"/knowledge-medium/pr-preview/pr-1987/src/data/rejectedUploads.js\":\"c443a6b2a564069b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/releasePowerSyncConnection.js\":\"f657ab48b45dbb65\",\"/knowledge-medium/pr-preview/pr-1987/src/data/repo.js\":\"f05276741f256532\",\"/knowledge-medium/pr-preview/pr-1987/src/data/repoProvider.js\":\"6da86dc6d0d4c464\",\"/knowledge-medium/pr-preview/pr-1987/src/data/rowProperty.js\":\"57f541b04c644038\",\"/knowledge-medium/pr-preview/pr-1987/src/data/searchFilter.js\":\"36bd73c4d404fe0a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/seedIdentityLedger.js\":\"0bbbd67d3ffe0d8c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/stateBlocks.js\":\"2038c77a1763b14e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/structuralEditPolicy.js\":\"1e115b14b14d36e9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/structuralInsert.js\":\"85bfbe0dd089aafe\",\"/knowledge-medium/pr-preview/pr-1987/src/data/subtreeDelete.js\":\"85ac68e457804c0f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncStreamLock.js\":\"4edac0fd23090a87\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncedTableSqlRecognizer.js\":\"6c3823877d294f13\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncedTableWriteGuard.js\":\"436ed37f8eef40e8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/targets.js\":\"bedf815fa0119dc2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeColors.js\":\"a4ed8a9b468e7f93\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeDefinitionMetadata.js\":\"d6cc7143b61cc18b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeDefinitionRegistry.js\":\"1ad4c16eaf2bf9a1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeExtraction.js\":\"43176ecf62cd773c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeInitialValues.js\":\"8552ae530bd61abe\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typePropertyGroups.js\":\"638958fa938ee75b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeSeeds.js\":\"16aaecbae48da669\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeTagger.js\":\"21b16edabb8d2a77\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typedRecords.js\":\"f183bc899c5cdf0e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typesPage.js\":\"e3008b1a1f34107e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userPrefs.js\":\"3e810084d7b84e2c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userSchemasService.js\":\"c6e3ebfb74ef4598\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userTypesService.js\":\"f2a9e206ef2bd551\",\"/knowledge-medium/pr-preview/pr-1987/src/data/valuePresetRegistry.js\":\"9027aa51580b3076\",\"/knowledge-medium/pr-preview/pr-1987/src/data/visibleChildren.js\":\"10b176fc20a5ac05\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceConversion.js\":\"83ee814f3632e703\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceFirstSync.js\":\"97766d242967894e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceIdNamespace.js\":\"c1ee26d717890ce4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceSchema.js\":\"c41b30b8afdd144a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaces.js\":\"333ecce3ff4c0b5c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/writeAheadLog.js\":\"7207ddae5093e05e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/BlockPasteShellDecorator.js\":\"e8cb2a830cca15b2\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/atTrigger.js\":\"5799dccdda962467\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/autocomplete.js\":\"afe3802edafa8ade\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/codeMirrorExtensions.js\":\"9c27a1fe24fa0dcd\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/contentFlush.js\":\"12c2312a9d5b17a9\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/defaultInteractions.js\":\"3f04fac0af9b7e72\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/editSettleSignal.js\":\"ba5b184e0b365d67\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/insertImage.js\":\"6af78db62aee759b\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/referenceCompletionRange.js\":\"ad2ce439ee03bbcf\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/referenceTargetTypes.js\":\"df173ddf38a8be1a\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/syntaxContext.js\":\"4ae19bc44fa5ca04\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/triggerMatch.js\":\"24886ba30965e3f1\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/AppRuntimeProvider.js\":\"b92d1c9d9ddf2b39\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/BlockFocusShellDecorator.js\":\"80f7d1f514438131\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/ExtensionRenderBoundary.js\":\"cbe53ce023e72cf7\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/PanelContentRecovery.js\":\"5276a7af2a2f12e4\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/apiCatalog.js\":\"ccdf5e4786bf1c3e\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/appRuntimeController.js\":\"fd07cd8ea7b82a07\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/approveExtensionHere.js\":\"6e6425414fd90c4d\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/armedCutAppMount.js\":\"01fd50b430f8b31a\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/batchableKeyedStore.js\":\"c4cac4ea739fb4d6\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/blockInteraction.js\":\"c39584d47ae8aa85\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/blockSelectionAction.js\":\"d0ad470157d97423\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/buildApprovalRecord.js\":\"8530610cf5000853\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/compileExtensionModule.js\":\"3e1da18c6c7ed95b\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/compiledModuleCache.js\":\"53989dc45d504b26\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/confirmExtensionApproval.js\":\"92965eea7a1228ac\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/continuousGestures.js\":\"612239f98710088c\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/core.js\":\"0feb2f6ef546413a\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/defaultRenderers.js\":\"3ed003ddda9f9908\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/definitionFanoutAppMount.js\":\"d9c698bca378fcf2\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dialogAppMount.js\":\"a419260491068436\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dynamicExtensionSeeds.js\":\"194df151546b2254\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dynamicExtensions.js\":\"332a4d85e2573e8f\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/exampleExtensions.js\":\"acc9671dbd236d33\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionApprovalStatus.js\":\"e41c6f52c1610b5f\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionImportPolicy.js\":\"0d403c580a1a0140\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLoadErrorToast.js\":\"a97bbcf835472674\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLoadErrors.js\":\"c7355b5eb22c46c6\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLookup.js\":\"c0dacebb4d0c4b80\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionToggles.js\":\"3638020a8048f064\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionUtilitiesCss.js\":\"dba7a9e68515779e\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/kernelPageDeletionGuard.js\":\"4b8e422789960adb\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/liveRuntime.js\":\"934cb298a91df0b3\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/normalizeExtensionSource.js\":\"7c3b1fc7deb85329\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/openExtensionsSettings.js\":\"68edb2b08dc57c2c\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/overridesCache.js\":\"8d33961543a7dd66\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/pluginIds.js\":\"0c996d8b6d7bc320\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/processorRejectionToast.js\":\"da826cf8c0bfd9a7\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/runtimeActions.js\":\"1737aacc4abe5cf5\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/runtimeContext.js\":\"357ab3593000ba75\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/staticAppExtensions.js\":\"7765824235b44c1e\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/staticDataExtensions.js\":\"103b541001476462\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/toastAppMount.js\":\"14eb8f41b0b3b3a2\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/transpileExtension.js\":\"3dd89912a47a3e2c\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/useOverrides.js\":\"5c3977382b0ea1a6\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/useShortcutSurfaceActivations.js\":\"a87a855101a3db16\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/discoverToggleTree.js\":\"11c484b1549068b7\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/facet.js\":\"1a1e815204298171\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/resolveAppRuntime.js\":\"64d32da4bba822b0\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/runtimeEvents.js\":\"35c31fe68bf558da\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/togglable.js\":\"0a7bed0a093c705c\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/variantFacet.js\":\"f176a7227fd472fa\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/verbFacet.js\":\"72019b570dfb5ab3\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/block.js\":\"f86a9a422af18b8a\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/focusedChild.js\":\"1f1457c741bf79c5\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/propertySchemas.js\":\"1fe50d7e809330fc\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/typeRegistry.js\":\"6a8eaad18d4b0521\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useAncestorCrumbs.js\":\"10fea965e2935a13\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useAutocompleteListbox.js\":\"c5bc3677459f63d3\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useDebouncedSearch.js\":\"0b1510102699be95\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useDebouncedValue.js\":\"21d44ccdd97e185b\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useFacetValue.js\":\"f73c511087396da3\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useIsFocalRender.js\":\"e8ab1e3e94131395\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useIsReadOnly.js\":\"4a1d8b984ff317a1\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useMaterializeBacklog.js\":\"72c876c3679881e3\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useMinuteClock.js\":\"36b7ccae51f45793\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/usePanelLayoutProjection.js\":\"0073ac7eeab86e8e\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/usePendingInvitations.js\":\"254b057fa5906de5\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useRendererRegistry.js\":\"4cbb67838a05f014\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useRetainedFieldRows.js\":\"67bd0bda350898c5\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useWorkspaces.js\":\"7eab3df8d05a4d54\",\"/knowledge-medium/pr-preview/pr-1987/src/lib/utils.js\":\"d2a44c54e0839007\",\"/knowledge-medium/pr-preview/pr-1987/src/main.js\":\"5c485d880178b0f3\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/MarkdownImage.js\":\"5213567d8535bb15\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/blockSeparators.js\":\"04a356514fa7ebfd\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/context.js\":\"cc802b1debf31fa8\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/defaultMarkdownExtension.js\":\"69d6ebc6bdb9bc64\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/extensions.js\":\"5d85891ad70767e7\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/renderMarkdownHtml.js\":\"9033dc5b956271da\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/sourceLines.js\":\"d269cc8a7e760503\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/sourceSpan.js\":\"24febf9632709f7a\",\"/knowledge-medium/pr-preview/pr-1987/src/minimal-editor.js\":\"596baa359102a36a\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/armedCut.js\":\"b2d64bdfeaba6c4d\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/captureMediaVerb.js\":\"1752ff5119ab5449\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/clipboard.js\":\"2c705c5f245dfe24\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/decision.js\":\"9ffe3845a0ed7abf\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/operations.js\":\"332707bb769ef597\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/account-header/AccountHeaderItem.js\":\"3a9865c095537f1e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/account-header/index.js\":\"d733267368779099\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"42d15668ad3eb360\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/askAgent.js\":\"4a8111125626811f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/askedStore.js\":\"6240e91d783d559a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"181f25391db3c137\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/chipState.js\":\"cfedcc0435391a75\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9a1e1f272c0264ea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/index.js\":\"14148e600339a7e1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"b7d36a80ccf17058\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b7833695be154208\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/schema.js\":\"e031151a284cd4aa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/AgentTokensDialog.js\":\"c16c7908cf535244\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/BridgePairingDialog.js\":\"fe1f10bd870cd258\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/addMedia.js\":\"fb6071ac0d827daa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/backlinks.js\":\"27880f90ca114822\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/block.js\":\"46286127fb2e3545\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/context.js\":\"9d5849cc4bba1148\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/displayIds.js\":\"30f792c15ddba123\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/index.js\":\"b787387eb68521e5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/outline.js\":\"c28e5bd6b3cc6d52\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/properties.js\":\"dfccbcc0c28eddec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/refs.js\":\"0275e15c6f7e635e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"93d089a80d07d3f8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/search.js\":\"a5d0878ffc8515b4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/shared.js\":\"b5d233cdc0ed449c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"a44f8706688145eb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/text.js\":\"5b6a0655437b160c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentWrites.js\":\"0d3074212d337c01\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/authoringCatalog.js\":\"2433167e6f3c5365\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/blockRefTargets.js\":\"10907985ff33e10f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/bridge.js\":\"ef5a5e2c10c87914\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/bridgeLoop.js\":\"e43ac674f35f5083\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/changeHistory.js\":\"31b76393901f7e65\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/commands.js\":\"f9945ff0a12bc58b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/commentsCommands.js\":\"c2de2c7748e3640c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dataExtension.js\":\"2ff912ec1bc15b95\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dataModelGuide.js\":\"1f4d74458a91a6a0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dayPropertyInputs.js\":\"21e0d934e50ba4bc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/describeRuntime.js\":\"a5b3a5807e3d8e1c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/extensionLint.js\":\"5551dc35301a1792\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/grainAudit.js\":\"04d67af92140d18c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/healthCommand.js\":\"085dcd262be6b958\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/index.js\":\"62bb0dcd90343718\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/presetIdentity.js\":\"15f1f65c56a72c74\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"495d7c5af85f438a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/readMedia.js\":\"4f32dc478ccb257b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/schema.js\":\"cfc943e72edcbb20\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/serialization.js\":\"8d82ba9156aacde3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/targets.js\":\"1872cd8279883e47\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/tokens.js\":\"98375c39e20af825\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/watchEvents.js\":\"6416b8242e4d0866\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/workspaceGuard.js\":\"1435a09f154de330\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/writeCommands.js\":\"e176d9dbf977410a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/AliasCollisionToast.js\":\"8a9962d29af263b7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/DuplicateNameBanner.js\":\"848e3bcb1c1085ac\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/collisionMerge.js\":\"1f095e5629311fbb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/dataExtension.js\":\"5627c020c45f27e4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/index.js\":\"b6f8e902646a4dd6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/mergeCollisionAction.js\":\"a536e713a4de011c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/pageStyling.js\":\"77367361851db71b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/rejectionToast.js\":\"6ad09fad06197b4f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/syncProcessor.js\":\"57364145293613a9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/actions.js\":\"21006f8f43847286\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/addComment.js\":\"bd38bf88d1f53b8c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/anchor.js\":\"58d9a15167f81878\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/anchorState.js\":\"d19b3538f92a962d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentCard.js\":\"59586f9818d9e124\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentLinks.js\":\"d1933f0e46240c71\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentMoveActions.js\":\"2fb4bc3d5791a108\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentTargetPicker.js\":\"832f2aa0b43b29cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/confirmThreadDeletion.js\":\"2e4e3ad063e7929f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/container.js\":\"7edbc902d562af6a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/dataExtension.js\":\"0fe8c3850100a449\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/deleteComment.js\":\"245e8b9d9a799508\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/highlights.js\":\"24e315f7c41bf48f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/index.js\":\"4c29eb58c400b3fc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/linkedCommentsPill.js\":\"42a192ef6d4a8390\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/margin.js\":\"29c257e572d2ba51\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/marginAnchorLinks.js\":\"217d7d71f6263de1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/marginSchema.js\":\"0df4666669ab45d7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/newComment.js\":\"77db3d0c1dac89e3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/placement.js\":\"d6462606ab7d9c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/queries.js\":\"b13a3d825def180a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotePosition.js\":\"5ce1a94efeb6f5eb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotedIn.js\":\"c88e88ba1a7d95b5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotedRange.js\":\"e4d635fc7fa388e0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/rangeRefs.js\":\"abd6f86f4c6e1931\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readHighlights.js\":\"b7997b8b96236530\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readSelection.js\":\"38847fe5e64863d7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readSelectionUi.js\":\"82a3cbd0c029ee3e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/reanchor.js\":\"a3dd5729b16bda50\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/schema.js\":\"c3d5d7ab7ed46629\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/scope.js\":\"16ca4e78e38512c9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/scopeThreads.js\":\"9a1e9bbcbfef2f18\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/splitRetarget.js\":\"83f27704fceb1a37\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/suggestionCard.js\":\"11039402dca31d16\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/suggestions.js\":\"9873e95f2148650c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/summaries.js\":\"86a438fc4dd3d8a8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/summaryBatch.js\":\"75ef35e0513cf590\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/surface.js\":\"d427ad702edc8bd5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/threadNavigation.js\":\"af29f85c8b7cc41c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/threads.js\":\"9a24d4b6c8a1158e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/ui.js\":\"ef16c87674f2ee6e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/uiStore.js\":\"1ec27f3efe4659d5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/appIntents.js\":\"6bcdd0ebba65a4bd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/confirmSharedContent.js\":\"cc5467f8d4a115c9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/index.js\":\"8f9ef2edc1b5658e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-update-prompt/index.js\":\"36117561abc549cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-update-prompt/status.js\":\"2c2995535d4a60ce\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"46dbdffb79036a73\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaBlockRenderer.js\":\"35552b919f363465\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaDownLaneReplicator.js\":\"73e290c030388fbd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaUploadReconciler.js\":\"43442006c499d957\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetDownLane.js\":\"e2737c9d2d6f5494\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetResolver.js\":\"6dcbd367a42ce76d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetUpload.js\":\"2ad8a93ed5c6fa0b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/attachmentCleanerIO.js\":\"25b5e1eceec7099d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/supabaseAuditIO.js\":\"4fe8978aa6a591c1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/blobStore.js\":\"ebbd44e1ab4e138b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/browserMedia.js\":\"a200f01737e37926\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/byteStore.js\":\"1a9a066d28859a53\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/cleanerIO.js\":\"1754157144259886\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/cleanupAttachments.js\":\"07228def12895647\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/dataExtension.js\":\"3353cd9f5499564e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/downLane.js\":\"6ed916b30060b4a0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/index.js\":\"e69728670ccb6fed\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/insertImageContribution.js\":\"b1aecd66e445d749\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/laneArming.js\":\"60ed6d34b485fca7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/laneLock.js\":\"8bc4f9968628f1fe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaBlock.js\":\"25b81346b2000f57\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaCapture.js\":\"fbaf2458ae23017e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaLanes.js\":\"87b94ee4ab166f96\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaViewers.js\":\"693f70836d222328\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaViewersFacet.js\":\"873dccc0304f71e5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/pasteCapture.js\":\"c22ce538478cf5b3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/resolver.js\":\"d8d2e8d15345849d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/retryUploadsAction.js\":\"4668e7deb7968faf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/storagePaths.js\":\"27d37bf77ec1093e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadDrain.js\":\"9cdf84d0fe64cc9e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadLaneStatus.js\":\"8cde3145aaafdff2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadReconcile.js\":\"0679c052df0f6e82\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadRecovery.js\":\"de6f1b405f9f0eae\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadStore.js\":\"53d32f8aa149d188\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/useAssetObjectUrl.js\":\"e7c5319a4c62b606\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"5cfcc78bb1fe310c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/BacklinksViewSection.js\":\"e528e73680ea18c6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/facet.js\":\"c63d94f238dec78c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/index.js\":\"5739194830e4c2ee\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/prop.js\":\"1b539b20050abedd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BacklinkFilters.js\":\"6d5a120323a96ed0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"b2e468d3371e3d22\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BlockEntry.js\":\"95b5d97228e8fa39\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/LinkedReferences.js\":\"39bd05971d3bd505\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"6fef3e2dd087401f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/dailyNoteDefaults.js\":\"fea9b002e476064b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/dataExtension.js\":\"130d5d3622a53674\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/edgeExclusions.js\":\"a0784bc1422db930\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/filterProperty.js\":\"33152de348d16e27\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/index.js\":\"8ac11f3291919fc5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"01c3d8827a77a695\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/applies.js\":\"c47381b21dd4a2b3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/countQuery.js\":\"99d761796fb854ee\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/expansionStore.js\":\"48056b177c401159\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/index.js\":\"e6f02b5f38c9d296\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"87d311e78f16effa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/presentationInvalidation.js\":\"7bde0a31e0d7e31a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/propertyEditorOverride.js\":\"f40de3ff3a73f025\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/propertyFilter.js\":\"916d3b20a2564ee8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/query.js\":\"434dddcd1e493fa3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/resolveFilter.js\":\"e6d3557bbfeae9ac\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/sourceBatch.js\":\"7f7a2da6a85d18f6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/sources.js\":\"de1a5d9abdd35464\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/useBacklinks.js\":\"f46a55c9d78c3880\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"341315a579a222bf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/BirthdayCelebration.js\":\"111f4573c6de1121\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/BirthdayOverlay.js\":\"e9bea4acd4566e72\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/gate.js\":\"da4169e43628d2c3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/index.js\":\"5d50b7dcd55f7872\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/wolfTheme.js\":\"c0eb9536fcde27c0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/BlockDragLayer.js\":\"6781511be4fa07d7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/dragController.js\":\"0c49c8e8a0d5b001\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/dropTarget.js\":\"61a98aa91b81b38d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/index.js\":\"c72c9f05e4910b3f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/projection.js\":\"9f203feac696b225\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-info/BlockMetaCard.js\":\"3dfe0a4d3e053ef6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-info/index.js\":\"eda020827ab8bd80\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/AddTagDialog.js\":\"73199755805e5896\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"e53f93df16b72e97\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/TagNameIssueHint.js\":\"595ac37909a4a29c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/addTagAction.js\":\"32bfd27b0884840c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/appendTag.js\":\"a05c5102025313a9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/config.js\":\"312319e497c74b2b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/dataExtension.js\":\"277e7990f51eb064\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/index.js\":\"964c7045b68de20e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/propertyEditorOverride.js\":\"ec150fcf6124e84f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/BreadcrumbList.js\":\"09da798647058cda\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"43399f6aef27c186\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/Breadcrumbs.js\":\"c64526b3e920b55e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"5928b845a4b4bb50\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"b7e335c60fa7961d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/index.js\":\"cf6b2f9acd010404\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"deed510e5020d2dd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/CharacterCountItem.js\":\"ba1bca2a956ee484\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d791843b6c90b73e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/actions.js\":\"422a50ddd04d78a2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/blockType.js\":\"454212a0696bb838\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/charCount.js\":\"d6695ba4e3fad1e2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/dataExtension.js\":\"ea11585e69be6c3f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/index.js\":\"1146148beb069d65\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/profiles.js\":\"3ff71aaa316269ab\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/properties.js\":\"b29493b8aee8f27d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/subtree.js\":\"b9e105717dcf44b0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/textCounts.js\":\"23ede03a4cf1a80c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/colemak-keybindings/index.js\":\"0777a55673735dfc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/CommandPalette.js\":\"0b7194fab2cd558a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/HeaderItem.js\":\"377138844964a6a1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/context.js\":\"af270c28457385ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/index.js\":\"49ae8706e2f5751a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/selection.js\":\"ef87e904b14d0226\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/toggleStore.js\":\"0210faa64408872c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/useCommandPaletteActions.js\":\"5bc025f22e838c1c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/ContributorBadges.js\":\"efaee46a4acaa403\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/ProfilePicture.js\":\"c6bb651fe3832309\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/author.js\":\"35de675bb6f9ca1a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/codeMirrorExtensions.js\":\"1b91a7044fb1133d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/dataExtension.js\":\"ac168b55b0ff3f34\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/index.js\":\"984ef97c72ac5701\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/mentionAutocomplete.js\":\"d658473b766bd29e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/processor.js\":\"61570d3af4e9ca2e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/profiles.js\":\"7b1496561fa698df\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/queries.js\":\"48e1973ec9f366a1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/schema.js\":\"ed067cc83128f09a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/useCommentAuthor.js\":\"6c1e3c77145a094e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"ad1f5daee80078ca\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/followOrigin.js\":\"c1f86d7ca93e3ef4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/index.js\":\"6d8badda975e01a2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"cbf1973fff744bcb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"627b38d5e6e325a9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/CalendarGrid.js\":\"d2fe47ed97c62baa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DailyNotePicker.js\":\"f95cfecce05d2473\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"7064a3c72f0b8e22\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateNavDecorator.js\":\"b3ef8f6da3c46afe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateScrubOverlay.js\":\"ae4b0449fdc5d479\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DayPropertyControl.js\":\"6481f9a9a9b1878b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DayValueReferenceControl.js\":\"76a5351f234c639c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/HeaderItem.js\":\"13769b0cf24d06e9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/ReschedulePicker.js\":\"8b3b3ac62d9832f0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/SpreadDatesDialog.js\":\"bb659cbe4b8b6984\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/actions.js\":\"e7efb18e57e958ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/blockDateAdapter.js\":\"0a0a969ff9e8d46f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/calendar.js\":\"ade7468e753e553a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dailyNotes.js\":\"0c242ad0fbec6882\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dataExtension.js\":\"788a0d0bec82aa8f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubActions.js\":\"9fe1bf2c174ec34e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubGesture.js\":\"dff75710139b397c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubGestureActions.js\":\"59bccd84707c4b2d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubRecognizer.js\":\"795d8c9e4bf273ff\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dayProperty.js\":\"615b3e8cf71106b8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f834e57bd471b7ea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/deletionGuard.js\":\"19ef6c618a241b75\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dueQuery.js\":\"05e5e01e80755e22\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/index.js\":\"0ae6e57e48d304d0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/landing.js\":\"1008a3c73987dab8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/localSchema.js\":\"d08392d870b55e1a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/referenceDateAdapter.js\":\"4248e78d938a4cf5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/rescheduleAction.js\":\"90f476ebc4359542\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/schema.js\":\"a88df0aeb4a83d77\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/spreadBlockDates.js\":\"44319a655be8ffbd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/spreadDatesAction.js\":\"6ed8575c17614549\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/today.js\":\"aa8fc2599f02157e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"8323ada88646764f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"4e8eb2698e88418b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/audit.js\":\"c74e6b98fe5d3b66\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/auditAction.js\":\"871fc3cdca24ee42\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/auditRanges.js\":\"387744ef3b2df7ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/diagnosticsSource.js\":\"baeaa50ca5e8499b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/divergenceScan.js\":\"c41d0ba8ab2bc8df\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/index.js\":\"f0c0a8380b7c2d37\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/propertyChildrenChecks.js\":\"78052229389e8397\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/referencesMirror.js\":\"fa5213b3635ca961\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/rowJson.js\":\"bb31d1d60627f924\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/schedule.js\":\"0124510fe8c2d6d3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/store.js\":\"90a82c56372f0409\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/action.js\":\"500a4187998b9e6a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/index.js\":\"d016787e803428cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/plugin.js\":\"74300a6257f1b5bf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"4d22c254e06f7ded\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/actions.js\":\"8cd57c38edec8ac4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/changeMarker.js\":\"2b7c6eb98a1edd8f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/diagnostics.js\":\"5d2d037b08fcf569\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/fileSystemAccess.js\":\"942ffbb3260db42f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/filenames.js\":\"7b74f4666ed870ef\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/index.js\":\"e4f2e064a2324143\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/mirror.js\":\"a7b7ff2f9ccac95a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/runLock.js\":\"54835b3cfea8955f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/runtimeHealth.js\":\"dcf8a03ba6fff811\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/schedule.js\":\"7bd0bd4c1c519512\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/store.js\":\"7f8c895ff5bd0688\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/default-themes/index.js\":\"09515c79b729e258\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/default-themes/themes.js\":\"9d93092d0f9890bd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/diagnostics/facet.js\":\"433c7e94454e66ca\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/diagnostics/useDiagnostics.js\":\"beaa3e9c05587c8f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/dismissals.js\":\"5c3440d441f1743f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/index.js\":\"86ff19ddfe7daa81\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/status.js\":\"15848206bb14b1fa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/store.js\":\"74f9139bd6859cb6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"dd387943d75bdede\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/ExtensionsSettings.js\":\"24a0c9bec392496a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/actions.js\":\"2577380abd4fb6d7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/config.js\":\"bd24b925f1c037cf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/dataExtension.js\":\"cf95c29908cd70de\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/effect.js\":\"0555042d2f8550c2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/index.js\":\"55e7944f8a6778cf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/propertyEditorOverride.js\":\"ab3e20b067783285\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/useToggleTree.js\":\"ee62bb5d131e5683\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/ExtractTypeDialog.js\":\"0026afe2ef4de1f1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"e9a61ebe488363cd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/PropertyShapePicker.js\":\"e284e2bae294aef5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/action.js\":\"3fbaffc18c3197bd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/index.js\":\"56cb2562140f363d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/FindReplaceDialog.js\":\"f4c661f401b841ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/HeaderItem.js\":\"e8b4a810905b5529\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/dataExtension.js\":\"6d6303f8f56603c0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/index.js\":\"1d100e8674820983\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/search.js\":\"886e16c5cca269f7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/toggleStore.js\":\"4ae16424de11a241\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/LocationPropertyEditor.js\":\"ac5cce0339f5ee53\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/MapView.js\":\"797c5d8305c4adde\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/blockTypes.js\":\"d4cfdf278913ea9d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/codeMirrorExtensions.js\":\"e43f47153587e0e6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/createOrFindPlace.js\":\"0204a8b06c4f7501\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/currentLocation.js\":\"d1c49f93544c0e0e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/dataExtension.js\":\"b096e36e685f7e51\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/geoContentDecorator.js\":\"2d0f207c81146993\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/googlePlacesClient.js\":\"3d42d78e581dd78c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/index.js\":\"681c713bb91d6008\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/locationsPage.js\":\"50ba5e3e7fd9dc30\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/mapViewport.js\":\"252bf305fa9b73f9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/pickCurrentLocation.js\":\"ec889d469a5318e0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/placeAutocomplete.js\":\"993f1f8da794f6e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/placeNameCollision.js\":\"d2b240f7eefe6035\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/properties.js\":\"b17897125f5d17b9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/propertyEditorOverrides.js\":\"a1a64134f09f8bdf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/query.js\":\"48f30b99d60b7297\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/usePlaceSearch.js\":\"ecf8f256c0c25ac5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"c91b90e14c4f00d3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"093061f1afe7062b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d796787ea0b0b0f1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/config.js\":\"4c318e6796d3dd81\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/dataExtension.js\":\"c1ca458695e80913\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/facet.js\":\"1201e03193bd36fc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/grouping.js\":\"780ed5b458201bd9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/index.js\":\"9da971fda45d14b8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e7d47a5008ed60f6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/query.js\":\"636bbfd774de1179\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/resolveConfig.js\":\"a28275059b3744d7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"0528dd4ec740f2b5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"e889ad96d38617f1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/HtmlDocumentContent.js\":\"2b16c2ee43e61af9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/HtmlFrame.js\":\"6efb76f448c2b3aa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/actions.js\":\"2adf38e3c63afc76\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/blockType.js\":\"30d4885fba3290a5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/confirmRunScripts.js\":\"12ef0acbd3093a6c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/dataExtension.js\":\"7da26880091f3d2c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameAnnotations.js\":\"5458e36bedf510da\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameDocument.js\":\"3438f34b0905fcac\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameTheme.js\":\"b45c80a90de00860\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/index.js\":\"2b2cee6316c68f86\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/scriptConsent.js\":\"34d3ba46e5e7dd40\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/sourceMap.js\":\"e111a71fd9303e5a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/useDocumentScripts.js\":\"aeb87617599cd4b6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/index.js\":\"7113dac4c0426d84\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/record.js\":\"d76401f4820d15f7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/recordStore.js\":\"c47c171ba1936783\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/responsiveness.js\":\"d9f60b7e1d5cd6ec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/schedule.js\":\"983fbb894846b8d2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/sessionContext.js\":\"f0f3763bf39d83b4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"8a5ea07ff7533ccb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"763e5624d588ff31\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/actions.js\":\"345cd83e3afed700\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/config.js\":\"4b4ddfdbc7779b1e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/dataExtension.js\":\"0112aa4f2b02b4ff\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/effect.js\":\"34f943006c6777e7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/index.js\":\"7340ecb61cf13a85\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/keyCapture.js\":\"1fc095d6ba93ccec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/overrideStore.js\":\"c6b26aa596e9f0a6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"87440ed0e1b55b42\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/HeaderItem.js\":\"6c62f6abf255b131\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/LeftSidebar.js\":\"3e96646864c1e544\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/actions.js\":\"48afe3e5a6fda633\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/facet.js\":\"f447b4eacbb9a664\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/index.js\":\"46bf75a6fe3eabcd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/shortcuts.js\":\"f287dff33038fc0a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/toggleStore.js\":\"49ee1c385c2e9454\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/MergePicker.js\":\"d8a3fb6ef8b1daef\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/index.js\":\"5198e75560a91174\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/mergeAction.js\":\"e412290a0168d366\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/strategy.js\":\"7f4723e1e0eaa6b9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/Button.js\":\"4c5b68c3e85b4157\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"1e31ecdaed16183f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/defaultItems.js\":\"7873e4de315978cd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/facet.js\":\"38bc732f069daa67\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/index.js\":\"1880aaf5632ef63b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"d09c5a49628d44fe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/actions.js\":\"650fa23658f2c947\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f2307811c58961b4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/facet.js\":\"db471e83503d42aa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/index.js\":\"3f4e84c9248466a5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/MoveDestinationPicker.js\":\"27f02bdcce1ca6a6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/blockSubtreeMembership.js\":\"92e9e4181146247f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/contextMenuItem.js\":\"bb8ae21be6c7262f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/index.js\":\"e94d674f551f158e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/moveAction.js\":\"b23c2cb8620176b3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/moveBlocks.js\":\"264148ee885ca0e1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/selectionAfterMove.js\":\"822126f78d338dff\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/TutorialBanner.js\":\"f7a207b31a4ac9e9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/action.js\":\"c4ff7aa79a2a71b8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/bannerDismissal.js\":\"ef7d623535c1bfc7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/documents/cheatSheet.js\":\"481aea10c056d44f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/index.js\":\"098ea95cdbed1080\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/keys.js\":\"6775c2fd065c063a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/landing.js\":\"59707207ef97e188\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/outline.js\":\"7b1478c5ffb651a5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/seed.js\":\"070e6fa80527aabe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6e1bbefc2efdb6dc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/analyze.js\":\"11f02ac4761d0cc3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/diagnosticsSource.js\":\"90e018711fb6f0a2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/index.js\":\"99beac4bc68b07a1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/load.js\":\"52ed9950d4e11bce\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/monitorRun.js\":\"99235701352bc5f0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/schedule.js\":\"4c54192d5c121c30\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/series.js\":\"60d7a30a8413ecad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/store.js\":\"415ef82c86df7d00\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/trendAction.js\":\"cff31db9e17222bc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/verdict.js\":\"af463e4d03727d3d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/clickToEditAction.js\":\"9d8d95f510a620c8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/index.js\":\"05a5fcaed4164918\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/interactions.js\":\"d626e8ca8971a45b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"4753c880159efef4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/MigrationGate.js\":\"d6a8fe49f020b1dd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/MigrationGateDialog.js\":\"16247097ddf94e3f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/action.js\":\"5457aa4d8fe35749\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/index.js\":\"e038efc4247fc2f6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/localRunMessage.js\":\"59deaf3f19382e7b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/plugin.js\":\"d498d086afbef4ab\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/progressReport.js\":\"d7c835bd831b2127\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/sweepProgress.js\":\"1a746ce171f6249d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/FieldRowRenderer.js\":\"13fe1f33d8d102f5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/ValueRowRenderer.js\":\"b51b481128276516\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/actions.js\":\"775f7116541aa7cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/autocomplete.js\":\"d180a4b26c80bd11\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/fieldRow.js\":\"fb24ba1802dbf5f1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/index.js\":\"56edcec00d9ffa17\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/referenceWarning.js\":\"c28c998f6a236484\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/valueAutocomplete.js\":\"1a80fe0fe11a7a73\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/valueSchema.js\":\"e98f131c28207f16\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/HeaderItem.js\":\"a3018b4aa568b842\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/QuickFind.js\":\"ebd2aa7c5de0a5b4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/index.js\":\"03197d7b5f80e9e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/recents.js\":\"10358f869c025948\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/resultItems.js\":\"801f9c1bc8b4db81\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/selection.js\":\"dea3025bb2baf93e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/toggleStore.js\":\"8ae235d23959639b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/HeaderItem.js\":\"dd01851996f39ce5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d92b53d5edba7a76\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/grouping.js\":\"45ca327243d961b0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/index.js\":\"eba23f55d2e6460f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/target.js\":\"67248b1f01b19904\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/codeMirrorExtensions.js\":\"8d65e8abc35e5217\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/contentPrefill.js\":\"375048d2e9d03a29\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/dataExtension.js\":\"49c5a91a3fb94c49\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/index.js\":\"97634cdef859c672\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"a7ab3b27f8bb39e4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/invalidation.js\":\"682b8a123b05ebfa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/localSchema.js\":\"6bae911593b6f5af\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/blockrefs/index.js\":\"4adefd11a83ccbe4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"bcb93843cae8ae39\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/index.js\":\"52792563f6f7665b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/referenceNode.js\":\"b95d879e10d218fa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e3bfbc73df1020b1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9c02a7ba4db3aecc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/index.js\":\"7f6c552562cc8752\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"04ceb1bf44177ee6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"1d1e61a8f15bce97\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/mergeRetargetProcessor.js\":\"7d55ab166ae25600\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/parseFence.js\":\"e66fd46536f4588e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referenceParser.js\":\"f037d66d51a466fb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referenceProjection.js\":\"0e109a0aec6c01b3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referencesProcessor.js\":\"cc80d52c272e9874\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/renameProcessor.js\":\"e385932e7a6a3c8a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/spanReplacement.js\":\"723065ef52e4f0c0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/htmlToOutline.js\":\"a202f26a6b95890d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/index.js\":\"ebdfc19c6a43b870\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3079bf7519b2ddac\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/pasteDecision.js\":\"f2659db7c574380d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/action.js\":\"9fc60010535d4704\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/blockIds.js\":\"59743f71a3b56f63\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/content.js\":\"60b9813641f24ce8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/effect.js\":\"fad49476b19730fb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/ids.js\":\"e7ce44774b1c62f8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/import.js\":\"50a1e63e31a7f964\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/index.js\":\"4dbe3437e14a10d5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/plan.js\":\"2f3569145aad677b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/plugin.js\":\"1378a1719f0f5a00\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/promotion.js\":\"0005e04e30f50aa9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/properties.js\":\"bae8f7b8263360f0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/references.js\":\"527008a8b8ca1060\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/report.js\":\"fb20c5cea97089e3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/roamMemo.js\":\"cb8c829135f5b311\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/runtime.js\":\"8967d97a2f984a80\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/schemaReconciliation.js\":\"b7e9b090ce43fab4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/srsMarkers.js\":\"008a9ddd446c288e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/todo.js\":\"cbd6d158f91b5718\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/typeCandidates.js\":\"41a13d69e9fccbf0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/types.js\":\"2118002e5d994690\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/search-health/index.js\":\"f06cddde806afc84\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/search-health/store.js\":\"ff65610fba0bb99f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/HeaderItem.js\":\"c923fd6d1b6858df\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"bb44510a77ddc2bc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/index.js\":\"1ca858036c77cd90\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/model.js\":\"5365b00892f82842\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/toggleStore.js\":\"8b16edb0c2aa40ef\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/useKeyInspector.js\":\"fbaa12c994762fa1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"9fa8d83f262f3f7d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/ShellDecorator.js\":\"75581b67e999deb8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/actions.js\":\"2703039877aae210\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/exclusionsFacet.js\":\"2dba76f68b828a82\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/index.js\":\"466371a810963454\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/shell.js\":\"91febdf118524989\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/surface.js\":\"5300b00355670984\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/walker.js\":\"f600b513381040b4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a400029fa5caada1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/dataExtension.js\":\"92d2a8479f4cc1d7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/index.js\":\"23aace37e689faef\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/indicator.js\":\"b6d64983276a637e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/moveSrsState.js\":\"3b848108bf63535c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"1363fe5a0fc69382\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/scheduler.js\":\"fb5afb81248e6600\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/schema.js\":\"d0796ea6341f2e82\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"773be6c13f892e43\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/srsClipboard.js\":\"21fcab427f0b6350\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2cdaa368d7a2e04b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8f0fbf67255a4d84\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/DeckPicker.js\":\"6ada04459595341f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewControls.js\":\"9fa87873b62267cd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8388b09887e82d51\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewSession.js\":\"59e44d4fedf5b5b7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/actions.js\":\"0c36c6190d429f66\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/archive.js\":\"6e0ea55256386421\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/dataExtension.js\":\"8b434a6f760c0826\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/deck.js\":\"b2af8f927ca3715f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/dueQuery.js\":\"7461ed24fccd6d1a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/gradeDecision.js\":\"327ac906e6fb0a95\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/index.js\":\"16fd03485051892e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/keyHints.js\":\"4190f2e67bbd4fe9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/reviewCardLayout.js\":\"406d2118c6e158ee\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/reviewProgress.js\":\"8d251523de311cb4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/schema.js\":\"9f927357ffcd13ea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/useDueCards.js\":\"f08c1218b78e5a77\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/startup-metrics/index.js\":\"3c7d41229c462da0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/startup-metrics/record.js\":\"04d2d988d4fc0ec8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/index.js\":\"56c58c6e7a0f4989\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/persistenceStatus.js\":\"f52e63df32754b86\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/requestAction.js\":\"b480fbed31bec0a6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/TypeChipsDecorator.js\":\"bfe353df5c2c2aa4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/codeMirrorExtensions.js\":\"420ac1ca7ee4a962\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/index.js\":\"0e829ed391030556\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/typeAutocomplete.js\":\"84d7defea598f42f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"29d5a860fbcf91d0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/actions.js\":\"18d2bcd2598ec13a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/anchor.js\":\"13ac44265a4a3dd4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/events.js\":\"2f7b0b5784440adc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/gestureActions.js\":\"04b41a4ade4f52c1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/index.js\":\"8149839163b40b17\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"cca796bba1b2f946\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/collect.js\":\"36a1ae131b500af0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/index.js\":\"e14321910cdd7516\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/record.js\":\"aefb8429345264e2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/RejectionDialog.js\":\"e2ba4c997a6e3738\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/SystemStatusHeaderItem.js\":\"789dd0111a5e4141\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/index.js\":\"11f52608d3adaf2a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/model.js\":\"a14a791b93353e7d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/queueCounts.js\":\"3d16a5a198631ea2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/rejectedHelpers.js\":\"e36682743a51e998\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/rematerializeAction.js\":\"3791038995663632\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/useHysteresis.js\":\"87546d25a345fea2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/ColumnHeaders.js\":\"545a5a5d84c5c619\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/QueryUi.js\":\"3edd3ffd53db91e3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/TableLayout.js\":\"5e3dc4e2e3b4e5c9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/actions.js\":\"ade0749ac8368736\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/cellEdits.js\":\"ff30ec68321ba294\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/childrenViews.js\":\"7e1a954532057c2f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/columns.js\":\"ca28c7e1cef40548\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/controller.js\":\"85696f8c8c6a060b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/convert.js\":\"dbedd9b1c5cba9d6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/dataExtension.js\":\"be3cd9797eba74d9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/index.js\":\"141c2445ee0331c7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/keys.js\":\"79ecd451b30d1019\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/model.js\":\"91b22b0034b0a8b1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/QueryText.js\":\"c215a4daecc74317\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/backfill.js\":\"ff1e39a5ea747d1a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/completion.js\":\"9392165c5c507456\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/format.js\":\"f06f9c52908fd1d3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/parse.js\":\"39f21bb66b207659\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/queryValue.js\":\"ed88803ef28f7895\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/registrations.js\":\"f1c8240f89ca1250\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/source.js\":\"e31707be4514dd9b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/registry.js\":\"2465dfe91145b6da\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/rowGutter.js\":\"2333170f375fe3de\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/rowVerbs.js\":\"50e0e6cc618d70ae\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/schema.js\":\"62cf088040ca3d7b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/sort.js\":\"6cd6301be07ea3c5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/effect.js\":\"07ee51f3afc26658\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/index.js\":\"981c923b0cbf9188\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/theme.js\":\"3d10472d3b8de701\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/actions.js\":\"56f81ead15a120a2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/dataExtension.js\":\"fcbc30397540c23f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/index.js\":\"cccd165641b0a3b8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/schema.js\":\"9d084d545b17beba\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/TouchSelectionLayer.js\":\"2e013af65c2330bb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/actions.js\":\"21a6a20396715962\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/defaultItems.js\":\"65b99777ce98929e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/facet.js\":\"d2c25ba5c0dbf7a5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/holdRecognizer.js\":\"2ed8ca0188a99b27\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/index.js\":\"49be85694a0ff8e6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/UpdateIndicator.js\":\"cb05d8c5d63bc6bb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/index.js\":\"41f11bd03601bdd5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/loadTimes.js\":\"fc01bb30cca0d7a7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoNotesRenderer.js\":\"230f7576098cdd08\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoPlayerRenderer.js\":\"8870553263284897\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoTimeStamp.js\":\"b0f0e030b2f986c0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/actions.js\":\"ebf8d26c25cad15b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/index.js\":\"39968997143a8403\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/markdown.js\":\"9d887dbd502b4389\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/notes.js\":\"986347d21d52e1e4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/registry.js\":\"8a0eb6b49ffbf1b5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/remark-timestamps.js\":\"b881d8ce0496c31e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/view.js\":\"9c94235c447ee9e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/LinkHints.js\":\"0234be7beb1d0cc0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/index.js\":\"85feba247e2503dc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/model.js\":\"6993075a074b3f3c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/settings.js\":\"2fae6987b5c56b32\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/actions.js\":\"e4cb0c6ea33ac7da\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/index.js\":\"e33aa140b89d164e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/interactions.js\":\"01f3e715a55cee53\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/workspace-header/index.js\":\"2d4d6511e2a84abc\",\"/knowledge-medium/pr-preview/pr-1987/src/registerServiceWorker.js\":\"e1dabbe8f025c100\",\"/knowledge-medium/pr-preview/pr-1987/src/requestPersistentStorage.js\":\"854093d26bbc1d22\",\"/knowledge-medium/pr-preview/pr-1987/src/services/authRequestDeadline.js\":\"46753501bd9c709b\",\"/knowledge-medium/pr-preview/pr-1987/src/services/authStorage.js\":\"07c0c4fda89c29ac\",\"/knowledge-medium/pr-preview/pr-1987/src/services/powersync.js\":\"736c44de00970df0\",\"/knowledge-medium/pr-preview/pr-1987/src/services/supabase.js\":\"160d7c8319f514d2\",\"/knowledge-medium/pr-preview/pr-1987/src/services/uploadErrorClassifier.js\":\"b2ba1ca134754dd3\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/ActiveContexts.js\":\"4f443afc1a949747\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/HotkeyReconciler.js\":\"96c7e66ed3632fc1\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/WipeLocalDataDialog.js\":\"5c66d2becc7056af\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionDispatch.js\":\"26d00f59dbb3a4e7\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionKeyHints.js\":\"1d556cd20de72606\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionRefItems.js\":\"a34be6c358cd53fc\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/applyKeybindingOverrides.js\":\"26687f603ec79068\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/blockActions.js\":\"16fe694b73a5cd91\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/blockMergeGesture.js\":\"a7bc2ca37f05323d\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/canonicalizeChord.js\":\"4530ad569e64ae2e\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/defaultContexts.js\":\"df5234745e6c6ac2\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/defaultShortcuts.js\":\"a2af055559bd98e1\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/effectiveActions.js\":\"0ffba085ae5b62d1\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/formatChord.js\":\"2d7671bfc844f22f\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/gestureAction.js\":\"8a59568d81c4bb7d\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/gestureBinding.js\":\"4f23fdc8fceec8cd\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/holdRegistry.js\":\"2f91d8d6b222c97b\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/keybindingConflicts.js\":\"e501840917968278\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/keybindingOverrides.js\":\"e1517469d17bd3f0\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/pointerAction.js\":\"4c49c4b51a7537b7\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/resolve.js\":\"ebc8bf04c6e65c9d\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/runAction.js\":\"06431cb099618011\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/sequenceMatcher.js\":\"b8b8db831a6fc1ab\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/types.js\":\"e9ae1025f0559a76\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/useActionContext.js\":\"aa7ecefb740c2c00\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/useActionDiscovery.js\":\"a0824deacb2d56fd\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/utils.js\":\"e94dcf457fbefe0d\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/bootStore.js\":\"33ade80c19ecca8a\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/previewDatabases.js\":\"b101d395e9597f37\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/byteTransform.js\":\"b9799158cd27ff72\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/attachmentCleaner.js\":\"be1db10706868e2b\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/attachmentParts.js\":\"4ebff9470f96b932\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/bundleParts.js\":\"a17d054b9f2d5337\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/bundleRecord.js\":\"71916459c87ee4a5\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/manifest.js\":\"0bffe7d6b215036d\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/takeBundle.js\":\"e57b5a5cbbe6730b\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/verifyBundle.js\":\"85946dee61ce3fb0\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/cleaningStage.js\":\"bbcd29c63d325570\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionKey.js\":\"fffb4adc56626f9a\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionServer.js\":\"4dd21dbc3acb52a9\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/flip.js\":\"c75db74b80674ac9\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/flipAttempts.js\":\"859ef0bfa2d476d4\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/pages.js\":\"4e8106db00eda3a2\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/preflight.js\":\"48f9642e0da24661\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/reseal.js\":\"9371f6293f4fca8c\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/runConversion.js\":\"62186331986f8693\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/runLock.js\":\"125e232d8d7f2c94\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/sealing.js\":\"aa00e941841db12c\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/sealingStage.js\":\"9b2aea3056889c10\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/stage.js\":\"46cc3364ba200a35\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/verifyReseal.js\":\"8d5769d867bedbca\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/aad.js\":\"878918f3d0edb283\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/aead.js\":\"4573abe9d3442c9f\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/base32.js\":\"53be016c6ed956b4\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/base64url.js\":\"205cd7ccb9656179\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/binaryEnvelope.js\":\"7c193640224743d4\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/byteAead.js\":\"a73660c4d5dee370\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/canary.js\":\"f67a641070c56d85\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/contentHash.js\":\"d49286aca94b582e\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/contentKey.js\":\"b614ac30a0301454\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/derivedIdNamespace.js\":\"c25e335aa417d297\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/envelope.js\":\"9786a66aa5f35678\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/hex.js\":\"ecd8ee52ed779afc\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/sha256Hex.js\":\"462160e8c59fa37c\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/workspaceKey.js\":\"5732ed16cabb872a\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/conversionState.js\":\"bf873c153687cffa\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/createEncryptedWorkspace.js\":\"2e2729caa8478997\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/pastedKey.js\":\"94e7ac51a6d72b2d\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"9fb859c1fee37b60\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/upgradeWorkspacePin.js\":\"55619daf3be13aa1\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/keyStore.js\":\"9c5e8e738a99dce1\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/mintWorkspaceKey.js\":\"bfdce214f6177b8a\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/modePin.js\":\"9bf15201a76fb7ad\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/openWorkspaceKeys.js\":\"58b2e47cbd429fb7\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/resolveWorkspaceEntry.js\":\"33e8f9c55548a80f\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/resolver.js\":\"3a7e62b77dd00244\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/workspaceAccess.js\":\"536e48017fc114fd\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/transform.js\":\"c84b806dc3ded1e6\",\"/knowledge-medium/pr-preview/pr-1987/src/themeBootDefaults.js\":\"a60616489fbb0c5a\",\"/knowledge-medium/pr-preview/pr-1987/src/types.js\":\"eec060550fa7baec\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/ClientLocalSettings.js\":\"400fb1a23061043a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/abortableSleep.js\":\"11dd4eb813e0d5a6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/array.js\":\"b81636296ec54f4f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/backlinkAutocomplete.js\":\"00221b3d977f16bc\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/blockCrumbs.js\":\"d7be1484bb10e3c0\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/blockrefAutocomplete.js\":\"73a5340b163b6748\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/cadencedIdleJob.js\":\"6251de88d9dbb1c3\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/callbackSet.js\":\"316397b7ec30a8e4\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/clientId.js\":\"aa693a5a6556e0ee\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/codemirror.js\":\"b579fe52f2c88542\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/codemirrorCompletion.js\":\"6126b8dfd839d4e1\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/copy.js\":\"b2b3d1fb0fb7613f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dailyPage.js\":\"a163f3be98b4af56\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dbForensics.js\":\"6ea6eaf66a7a10d0\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dbForensicsHooks.js\":\"4a2f06662e91f606\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/deleteBlockThroughUi.js\":\"d31f34b1d4154061\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dialogs.js\":\"29d570d453df519f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dom.js\":\"0335efe27deea0c2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/downloadBlob.js\":\"ccb9e012d5539787\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/drawnWalk.js\":\"5073e29941f86bd5\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/exportSqliteDb.js\":\"91f0e68cfc7edeba\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fileSystemAccess.js\":\"b49d72e9d2b00f8c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/flipSlide.js\":\"4f4f8712f5288805\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fnv1a.js\":\"fff41422e33e615e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/formatBytes.js\":\"e5a1ed4cbc79d45b\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fuzzyRank.js\":\"d092f629379ceadd\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/idbKeyedStore.js\":\"122bae5a7470026e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/idleCallbackPolyfill.js\":\"7cd08312741a6530\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/keyboardAwareScroll.js\":\"7bfba532442f5e62\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/keyboardViewport.js\":\"1ac75450dff5cfdf\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/lastWorkspace.js\":\"b8ed01899bb000d0\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutColumns.js\":\"1dfbaf1c00b103a1\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutSessionDom.js\":\"caa7103fd8da048f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutSessionId.js\":\"dc68a7f040a32a04\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/linkClickGestures.js\":\"00aa80187cbb34f4\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/linkTargetAutocomplete.js\":\"2aaf422bf399c78e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/localDbCorruption.js\":\"1f625c25e25b8ea5\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/localDbRecovery.js\":\"8818ee8f5ba53ee6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/markdownParser.js\":\"20536199e664bb18\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/memoize.js\":\"27e1947286a5aca5\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/nameFieldCommit.js\":\"2d895d840e0a1acf\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/nameList.js\":\"5e7a4c1e90186cb0\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/navigation.js\":\"ea9a94901d538201\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/omnilinerNamespace.js\":\"1bd0b56da26118e7\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/opfsPageScan.js\":\"58e10b1cecaa2240\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelClearance.js\":\"c97ac85d311ad02e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelHistory.js\":\"e54f2f7fd6e38921\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelLanes.js\":\"7c715a862d16a56e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelLayoutProjection.js\":\"591755ff90e2a72e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelScrollAnchor.js\":\"6f43dbfe1cd7c65e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelUrlFlags.js\":\"ca14764c90b58a87\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/platform.js\":\"40dff9d110a553ed\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/pluralize.js\":\"934114ec734a3a18\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyCreation.js\":\"8ca62583ddc2a14c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyNavigation.js\":\"3435558d5d82f81a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyValueContext.js\":\"17450ad4ce110b77\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/react.js\":\"7e68cab0f0c0f412\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/relativeDate.js\":\"7569d06c84c57fe2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/relativeTime.js\":\"695e0bcf43efb6b6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/renderScope.js\":\"d6f581de474e8acb\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/resolvedThenable.js\":\"59e015f0903cb4ab\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/routing.js\":\"9c8f4ee48fcc8d14\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/safeMode.js\":\"f0df01941d7fbc84\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/scheduleIdle.js\":\"6204cf378bc0f2ea\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/screenWakeLock.js\":\"3b4f2ed4f8597d6a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/selection.js\":\"9470cee163209c51\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/softKeyboardGrab.js\":\"75892f3ac263fbc9\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/startupTimeline.js\":\"7ad5808ea36d8c7a\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/state.js\":\"047723b4889bc147\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/string.js\":\"fea2634e91184279\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/surfaceZoom.js\":\"268cb6a7dadb5f6f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/time.js\":\"b4c501a37d559d61\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/toast.js\":\"08194d27725e1566\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/toggleStore.js\":\"fef5e1adf3256be4\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/untilStopped.js\":\"8c028f4ca8ee8783\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/userActivity.js\":\"e695e2f300fac319\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/viewTransition.js\":\"46adee088527a9a1\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/viewport.js\":\"7d9c809440d3aed2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/webLock.js\":\"d430dec85871ccea\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/workspaceRecovery.js\":\"c13637803b40f95d\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/workspaceSnapshotStore.js\":\"9553ddcefb5cf431\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-compiler-runtime.js\":\"fe1989293628466b\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-client.js\":\"fefdc7ca5de849f9\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-server-edge.js\":\"f31dda8590f261bc\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-server.js\":\"d506a6e8b5875411\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-static-edge.js\":\"aa4554cc27c484be\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-static.js\":\"b9ff0631fc118ffc\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-test-utils.js\":\"27ae064438bc30c6\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom.js\":\"de6c0a2df11d3907\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-jsx-runtime.js\":\"8d7da694f7cb786e\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react.js\":\"7411630e35ceb759\",\"/knowledge-medium/pr-preview/pr-1987/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1987/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1987/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

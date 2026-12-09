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
		buildId: "67b86ae471aa-c9f36aef",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/\":\"6a3fcf40e31a9ce7\",\"/knowledge-medium/pr-preview/pr-1987/index.html\":\"6a3fcf40e31a9ce7\",\"/knowledge-medium/pr-preview/pr-1987/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-1987/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1987/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1987/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1987/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/app.css\":\"263d920369ec2607\",\"/knowledge-medium/pr-preview/pr-1987/assets/FacadeVFS-CgbQnN93.js\":\"ff4bee1252560344\",\"/knowledge-medium/pr-preview/pr-1987/assets/OPFSCoopSyncVFS-B_QKJ6wL.js\":\"cea3405516648da5\",\"/knowledge-medium/pr-preview/pr-1987/assets/OPFSWriteAheadVFS-JSpYEJYP.js\":\"261bfa9f6b3e3024\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-BJXSZyc1.js\":\"e19205c06fccc8f6\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1987/assets/wa-sqlite-async-BffP3XN_.js\":\"8b54645e04162a2f\",\"/knowledge-medium/pr-preview/pr-1987/assets/worker-C9slDogv.js\":\"ea0e1a2166e000b4\",\"/knowledge-medium/pr-preview/pr-1987/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-1987/chunks/app-DVGD4jxm.js\":\"7eb77c389c7cbf75\",\"/knowledge-medium/pr-preview/pr-1987/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-1987/index.js\":\"6701294bada5adbe\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-1987/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-1987/assets/AccessHandlePoolVFS-BOtpMF6X.js\":\"86903a5d628a5d16\",\"/knowledge-medium/pr-preview/pr-1987/assets/IDBBatchAtomicVFS-DMjZNiLC.js\":\"f20d14467790c7d2\",\"/knowledge-medium/pr-preview/pr-1987/assets/MemoryVFS-CmctubJD.js\":\"e513d9e6d7b7e994\",\"/knowledge-medium/pr-preview/pr-1987/assets/SimpleOpfsFileSystem-BirkTspu.js\":\"e94eda7070fc8614\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-BOUTJOFz.js\":\"ac915544f2c9ab91\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1987/assets/mc-wa-sqlite-async-bdj5n03e.js\":\"5b77550da80e7239\",\"/knowledge-medium/pr-preview/pr-1987/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-1987/chunks/AccessHandlePoolVFS-sLInUJPu.js\":\"b51d8490ba81c2a0\",\"/knowledge-medium/pr-preview/pr-1987/chunks/FacadeVFS-CuAkSW4m.js\":\"bef60c7c6857a3eb\",\"/knowledge-medium/pr-preview/pr-1987/chunks/IDBBatchAtomicVFS-Bpfh6nA-.js\":\"7016aa288c9d75fe\",\"/knowledge-medium/pr-preview/pr-1987/chunks/MemoryVFS-D8AAxMPC.js\":\"59507841d5d315d3\",\"/knowledge-medium/pr-preview/pr-1987/chunks/OPFSCoopSyncVFS-DGXB7iNm.js\":\"ba98e648abfaeb46\",\"/knowledge-medium/pr-preview/pr-1987/chunks/OPFSWriteAheadVFS-C447p-bR.js\":\"54d5d66401cbd453\",\"/knowledge-medium/pr-preview/pr-1987/chunks/Preview-C36G3fOS.js\":\"1c54845da2164fdf\",\"/knowledge-medium/pr-preview/pr-1987/chunks/SimpleOpfsFileSystem-B-6T7ge0.js\":\"cf2f202e7bf55dcf\",\"/knowledge-medium/pr-preview/pr-1987/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/pr-preview/pr-1987/chunks/card-CGVShK9t.js\":\"cb4fdd38a7b5233f\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-1987/chunks/dist-Dn4q9_rt.js\":\"70f412d00df1dc0c\",\"/knowledge-medium/pr-preview/pr-1987/chunks/freezeExtensionImports-Dn4vLjZv.js\":\"eaf62aa4c62d385f\",\"/knowledge-medium/pr-preview/pr-1987/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-1987/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/pr-preview/pr-1987/chunks/mc-wa-sqlite-CwSH3k4-.js\":\"aa2c4b35ebc7669e\",\"/knowledge-medium/pr-preview/pr-1987/chunks/mc-wa-sqlite-async-DAZn4Kql.js\":\"8572e7733b630050\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react--VI3i9il.js\":\"4abe285093aacb7a\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-CW3Ae4Bg.js\":\"f8ae97256dd4a8cf\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-ChlTAaJZ.js\":\"5fee7ecc15765aa1\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-CrHUy208.js\":\"6692140474e76a48\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-DPKgRxhf.js\":\"dbd968bbdc7fef28\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-TaCurwdI.js\":\"9a26d2850409ba1a\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-TrXtx4vC.js\":\"81a1781abbc080be\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-ZZckQHoX.js\":\"eaa8aa7502a0e6b6\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server-legacy.browser.production-CpPspXzX.js\":\"edb6c77e1acb2c3b\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server.browser.production-C6f3a6S6.js\":\"9f8f68f202accea6\",\"/knowledge-medium/pr-preview/pr-1987/chunks/react-dom-server.edge.production-BycZl74h.js\":\"fda02942cfffdeb9\",\"/knowledge-medium/pr-preview/pr-1987/chunks/server.browser-B1sZB67J.js\":\"f4d97fe72c0f2e93\",\"/knowledge-medium/pr-preview/pr-1987/chunks/textarea-B4b988s-.js\":\"75962536112b9fd4\",\"/knowledge-medium/pr-preview/pr-1987/chunks/ui-B2bgZ7gy.js\":\"f9313fe96faf4ef8\",\"/knowledge-medium/pr-preview/pr-1987/chunks/wa-sqlite-DFaeuuFn.js\":\"d5115caf3261c03c\",\"/knowledge-medium/pr-preview/pr-1987/chunks/wa-sqlite-async-CPPxZzVN.js\":\"e5a730993b6fb588\",\"/knowledge-medium/pr-preview/pr-1987/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-1987/extension-utilities.css\":\"2cfde8c26e405965\",\"/knowledge-medium/pr-preview/pr-1987/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-1987/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-1987/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-1987/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-1987/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-1987/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-1987/src/App.js\":\"0c3345cbeab73d94\",\"/knowledge-medium/pr-preview/pr-1987/src/appUpdate.js\":\"2820b86d9b1bb053\",\"/knowledge-medium/pr-preview/pr-1987/src/appVersion.js\":\"964e0b225b0f3593\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/initialLayout.js\":\"26e3fbb61a4ac39b\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/openWorkspaceData.js\":\"8e066b77d9674afa\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/resolveWorkspace.js\":\"52816a4c8c8a3a49\",\"/knowledge-medium/pr-preview/pr-1987/src/bootstrap/workspaceBootstrap.js\":\"e52296ca5b6e8873\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockComponent.js\":\"b7c64676cc1b5ae3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockCrumbs.js\":\"ee6c27485eff1e83\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockEditor.js\":\"6c7b3467d378fe59\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockLoadingPlaceholder.js\":\"1df4b398a9fd80ce\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockProperties.js\":\"4fcb8bd629fd93be\",\"/knowledge-medium/pr-preview/pr-1987/src/components/BlockSearchPicker.js\":\"043a2ea3e31cab4d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ConfirmBulkDeleteDialog.js\":\"2b0b5008c64f36e0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ConsentDialog.js\":\"5933d14621a9b30e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/DividerHandle.js\":\"b137c66cb6d3f8e9\",\"/knowledge-medium/pr-preview/pr-1987/src/components/DraftEditor.js\":\"f21531ef88f37f6b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/GutterPill.js\":\"e22e922df5fdfaaf\",\"/knowledge-medium/pr-preview/pr-1987/src/components/Header.js\":\"33711635c905ebef\",\"/knowledge-medium/pr-preview/pr-1987/src/components/LazyBlockComponent.js\":\"df6a79b2bdd9004d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/Login.js\":\"e4e9bcb85c2d326a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ZoomableSurface.js\":\"ffffe2ab6880cd04\",\"/knowledge-medium/pr-preview/pr-1987/src/components/editModeKeepalive.js\":\"4e40cf5f6093bcab\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyDisplay/PropertyDisplayScope.js\":\"e144e468a59daf7c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"7e4b60ac00d03630\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/RefPropertyEditor.js\":\"be758d136e3c7209\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/RefTargetTypePicker.js\":\"912f39d705dc9c37\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/SelectPropertyEditor.js\":\"3bc4ce54d0390b26\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/TypesPropertyEditor.js\":\"d2a87e739d259c5c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/defaults.js\":\"941ea9e8f1d24eaa\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/kernelValuePresets.js\":\"24d338cd3f06e5cb\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/selectablePresets.js\":\"74b696f91bedc1da\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyEditors/typesPropertyUi.js\":\"36315471a6a8c540\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/AddPropertyForm.js\":\"2dd945b6184bde9c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/PropertyPicker.js\":\"970d34cdd749df51\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/PropertyRow.js\":\"7cf1776db9f20f28\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/Rows.js\":\"002d1f6ed677aa01\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/actions.js\":\"b317b74fc4abe6eb\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/declarationOnly.js\":\"a1497162d7b144c0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/layout.js\":\"06026e9e2b868c83\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/model.js\":\"f43e43ef89c1739c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/shapeUi.js\":\"5d55c92d87fd2829\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/shapes.js\":\"b1251c579f93e847\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/usePropertyEditingActivation.js\":\"c9170dab286b23a6\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanel/visibility.js\":\"c6e94031f3206a94\",\"/knowledge-medium/pr-preview/pr-1987/src/components/propertyPanelSections.js\":\"42c1776887b7ddd2\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockEmbed.js\":\"53651225c877fdfa\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockLink.js\":\"ba52734d03eb6411\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/BlockRef.js\":\"23ec953c1844f08c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/CompactReferenceLink.js\":\"9283011abd426867\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/ReferenceLink.js\":\"03f0a56aedb7c49f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/cycleGuard.js\":\"250d484eac1680f1\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/cycleGuardContext.js\":\"a0760ff96a32d335\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/linkInteraction.js\":\"0b4ff84c436652c5\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/referenceLayout.js\":\"cbbf5c840bce8b1a\",\"/knowledge-medium/pr-preview/pr-1987/src/components/references/useBlockRefAncestors.js\":\"8269baca19be99fe\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockGutter.js\":\"932faf45f9c7e78c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockInfoDialog.js\":\"f46124e50353febf\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockReadText.js\":\"ea54e6d859e81b9e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BlockTypeBlockRenderer.js\":\"eb25daeac7a4c2ef\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/BulletHoverCard.js\":\"0666aea716910af8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/CodeMirrorContentRenderer.js\":\"7f5d582f437e7c97\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"37409e1cc81a8b8f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/ColumnResizeHandles.js\":\"c450b1792d7f9bc4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"416a8e8154963b1e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/DefaultBlockRenderer.js\":\"0729e5f0abac7ab7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/LayoutRenderer.js\":\"0ca22a2fa5fda17c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/MarkdownContentRenderer.js\":\"48cdd94c34265b17\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/MissingDataRenderer.js\":\"ce38d090eb53c182\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/PanelRenderer.js\":\"e14cc69d6ea65cfd\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/PropertySchemaBlockRenderer.js\":\"49ff90778fee1839\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/TopLevelRenderer.js\":\"d9b557107da8cf50\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/blockGutterMode.js\":\"6e3259a1aa8cba2e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/blockTitleText.js\":\"9457245288285bb1\",\"/knowledge-medium/pr-preview/pr-1987/src/components/renderer/layoutRootContext.js\":\"c1b7397e0d5bc04e\",\"/knowledge-medium/pr-preview/pr-1987/src/components/typeChip/TypeChip.js\":\"1bfc8207ade34500\",\"/knowledge-medium/pr-preview/pr-1987/src/components/typeChip/chipStyle.js\":\"7f18779178b35f5b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/anchored-floating.js\":\"cc57b633788d4194\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/button.js\":\"4d3f8e52a9abe826\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/card.js\":\"cfcf4b53d4e89d90\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/checkbox.js\":\"41f550a607c4017c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/collapsible.js\":\"d59b8d717c74fa08\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/command.js\":\"d801b56f232ed3d7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/context-menu.js\":\"120d35737f74c06b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/dialog.js\":\"907954c4e9e95fc0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/dropdown-menu.js\":\"e39c0d2c91951c17\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/floating-listbox.js\":\"f8d1d1e31ba8e78f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/index.js\":\"78f750bf264fe1d8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/input.js\":\"5a0e7b139662f44f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/kbd.js\":\"7a0a219c11021d0d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/label.js\":\"34a4b6849b453122\",\"/knowledge-medium/pr-preview/pr-1987/src/components/ui/textarea.js\":\"b42b4282fc62e7c7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/useEditModeYieldKeepalive.js\":\"b297e7341f4a68ff\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/BootFallback.js\":\"f3f3fc3616fe376d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/FocusedRowLazyMount.js\":\"48c03bcb5a30fde5\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/LazyViewportMount.js\":\"84bfd1673eaf0910\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/LocalDbCorruptionFallback.js\":\"ce22eba26338a99c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/error.js\":\"7372f25891d12b0d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/lazyMountRegistry.js\":\"ad17555f6b0b0aa0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/util/suspense.js\":\"11979f365e9aca5b\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/CreateWorkspaceDialog.js\":\"ff48746417619a0f\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/PendingInvitations.js\":\"1b95bf185f15f36d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/SyncProgress.js\":\"84184bae3258d3bf\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/UnlockProgress.js\":\"33a63100dc6247db\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceKeyGate.js\":\"8fd91107d0fc10c5\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSettingsDialog.js\":\"0ce44e4123f9cd33\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSwitcher.js\":\"e0d6abcffd920c67\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/WorkspaceSyncGate.js\":\"b37285db21c089d7\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/ConversionFlow.js\":\"5f884bf32d70ec85\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/ConversionFlowHost.js\":\"7c6da3cc523112a4\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/EncryptionSection.js\":\"d1bd6add28f3222d\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/attachmentPrompts.js\":\"423b8457362ee70c\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/bundleFolderPrompts.js\":\"4e52efcf03745254\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/conversionFlowDeps.js\":\"1e9060d98a350ff0\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/conversionFlowStore.js\":\"01327728fb342425\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/flowUi.js\":\"4c1fb86bc15a85b6\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/conversion/useConversionRun.js\":\"6d2ab177e6c0c1c3\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/keyUi.js\":\"95cda0996e72ab90\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/useCloseOnKeyLoss.js\":\"543ec01ae8b642b8\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/useCloseOnServerE2ee.js\":\"42ffe0a6bf563b85\",\"/knowledge-medium/pr-preview/pr-1987/src/components/workspace/workspaceUnlocked.js\":\"ec9d6bf126d3f68d\",\"/knowledge-medium/pr-preview/pr-1987/src/context/backgroundSubtree.js\":\"7a7f233b8e3ee79f\",\"/knowledge-medium/pr-preview/pr-1987/src/context/block.js\":\"c55ae0015ef631c4\",\"/knowledge-medium/pr-preview/pr-1987/src/context/layoutWsContext.js\":\"e514184a086a3779\",\"/knowledge-medium/pr-preview/pr-1987/src/context/propertyDisplay.js\":\"8cc1712b89db54bc\",\"/knowledge-medium/pr-preview/pr-1987/src/context/repo.js\":\"75949a9f9d7f628e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/aliasClaim.js\":\"4997b3f5dd23ecae\",\"/knowledge-medium/pr-preview/pr-1987/src/data/aliasSeatNamespace.js\":\"d576fdf85a0c293d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/blockData.js\":\"c3f99ec824ac6aeb\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/blockType.js\":\"5f8a4417ad2a6c68\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/changeScope.js\":\"f9e176d84096298e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/codecs.js\":\"efbd0e6deff63a00\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/derivedData.js\":\"6edf250b10041942\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/errors.js\":\"5a62485723549684\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/events.js\":\"de4199c4a24b4691\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/handle.js\":\"442eff3a2f2a7c3d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/index.js\":\"a302ac7a3a733c36\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/mutator.js\":\"112028242f04a76f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/processor.js\":\"d4b196413f3fd182\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/propertySchema.js\":\"fe8f3bc3e887d3ff\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/query.js\":\"d263cf71121e58b0\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/sameTxProcessor.js\":\"a6c8d77575264d6b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/schema.js\":\"442eff3a2f2a7c3d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/tx.js\":\"442eff3a2f2a7c3d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/typedBlockQuery.js\":\"3d671aa0b2766e62\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/user.js\":\"815e7b0587445499\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/valuePresetCore.js\":\"14f8a068c6e0a740\",\"/knowledge-medium/pr-preview/pr-1987/src/data/api/valuePresets.js\":\"9948a1e31896800c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/attachmentCleanerIOVerb.js\":\"d75721231068c91e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/block.js\":\"a5ba238a174abf05\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockCache.js\":\"f297ca1985ac14ad\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockId.js\":\"0cdef44937c30d95\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockLiveness.js\":\"486a9d0cd6d9708f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockMerge.js\":\"39d292e06c547f9c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockSchema.js\":\"c127c0d60df4052c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockTypeLookup.js\":\"d12ba3838c98c1e7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/blockTypes.js\":\"abc9951e1d052e63\",\"/knowledge-medium/pr-preview/pr-1987/src/data/childrenView.js\":\"eb00868201afadbf\",\"/knowledge-medium/pr-preview/pr-1987/src/data/clientContext.js\":\"6d09caf3df351999\",\"/knowledge-medium/pr-preview/pr-1987/src/data/dbFileSiblings.js\":\"1cad91e1c31734f9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/definitionSeeds.js\":\"b8d6264ecc0c4f79\",\"/knowledge-medium/pr-preview/pr-1987/src/data/derivedIds.js\":\"6a95a0a0337766ad\",\"/knowledge-medium/pr-preview/pr-1987/src/data/drawnSubtree.js\":\"547cd8a66f15f3b6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/facetBridge.js\":\"145ac591a60e2541\",\"/knowledge-medium/pr-preview/pr-1987/src/data/facets.js\":\"841a4a04409a3a88\",\"/knowledge-medium/pr-preview/pr-1987/src/data/globalState.js\":\"82599f8ad94d4331\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/aliasClaimRederiveProcessor.js\":\"13130a34d07f6364\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/ancestorBatch.js\":\"df11ed5ffe9a2299\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/blockTypeTypeifyProcessor.js\":\"9a171b476f19e36f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/clientSchema.js\":\"52dfbe43ac49b042\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/commitPipeline.js\":\"db8f8355f91a7826\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/devAssertions.js\":\"06f26159455aefdc\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/firstSync.js\":\"f9c54f6c20cea871\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/freshInitialLoad.js\":\"6f95ee4460a868f1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/graphBackfillClaim.js\":\"6043c432284bd73c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/handleStore.js\":\"1ec0d28b3cfc6529\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/idleMarkerJobs.js\":\"217829c21392c8ea\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/initialDownload.js\":\"b87b066b8e43ece7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/initializeClientDatabase.js\":\"03719028b1ad33f2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/jsonCanonical.js\":\"98640d3303f8a72e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelInvalidation.js\":\"a2e8fc66a00b013e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelProcessors.js\":\"91eb708ae38979b8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/kernelQueries.js\":\"14c43e791a64a4e9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/mergeTypeMembershipProcessor.js\":\"53d6e9d09b00cbea\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/normalizeReferencesProcessor.js\":\"6c519e3389a40cb9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/poolInstrumentation.js\":\"0e770368de0bfe45\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/processorRunner.js\":\"1d2cda82fabf8475\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyCellBackfill.js\":\"f8e57d66734d262e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyChildMint.js\":\"b9e5c8354768f28a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyChildrenProcessor.js\":\"5001fd1c677d1b02\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyDefinitionChangeProcessor.js\":\"169385ced31b9bd2\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyDefinitionSynthesis.js\":\"ae99137b5b8611a1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyKeyScan.js\":\"2f3c6161db43b9f8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertySchemaResolution.js\":\"12c3508d9fab9bc6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/propertyValueEdits.js\":\"613723c1aabeb7bd\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/raiseProtocol.js\":\"08252d03dd97e7eb\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/readBatch.js\":\"3fa73c8976215d4e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/readerCatchUp.js\":\"8f69a5f945f3d466\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/refProjection.js\":\"2bc22b48eaf563f1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/referenceTargetLookups.js\":\"c614f49b94aed7f6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/referenceTargetProcessor.js\":\"dd29f4bf6acab565\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/replayMerge.js\":\"e206eb8ec3c4e664\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/sqlBinds.js\":\"447803826bc0c3cc\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"70b816d7dba47d56\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/arrivalProcessors.js\":\"aebbf997b100a130\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/invalidate.js\":\"51c8079100e19c59\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/materialize.js\":\"e152778ee6d24dd5\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/observer.js\":\"14e11b578c329593\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/syncObserver/reconcile.js\":\"e42a4e344310ad58\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/timingMetrics.js\":\"d2dd40fddcc27f60\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/treeQueries.js\":\"535ec510e751c27b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/txEngine.js\":\"de2c886d4e44953e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/txSnapshots.js\":\"35db4851b0c644e6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/typedBlockQuery.js\":\"6d73d47f5c38f320\",\"/knowledge-medium/pr-preview/pr-1987/src/data/internals/undoManager.js\":\"c3ba52e1f1b5e10f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/invalidation.js\":\"7759c79a746d0332\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelDataExtension.js\":\"e9c172de977e4f7e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelPage.js\":\"142694c869e0571e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/kernelValuePresetCores.js\":\"dd8270f534396f72\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbCorruptionSignal.js\":\"7a2c6c51a9b943af\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbStorage.js\":\"30e68db0c7412af0\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localDbVfs.js\":\"f566a3de062dd8a4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/localSchema.js\":\"517b70eefbfcb09e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/maintenance.js\":\"882ed63866bea93b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/mergeProperties.js\":\"5068f4bfd01d6ff9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/metricsConsoleHook.js\":\"644eed822da9e8b4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/migrationsPage.js\":\"c921a5484d06411a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/mutators.js\":\"529efe805200ca76\",\"/knowledge-medium/pr-preview/pr-1987/src/data/orderKey.js\":\"9501860a6beaac69\",\"/knowledge-medium/pr-preview/pr-1987/src/data/orderKeyPlacement.js\":\"8cb07a174b23c288\",\"/knowledge-medium/pr-preview/pr-1987/src/data/outlineSurface.js\":\"c8c941782847e234\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pendingEditorContent.js\":\"72a78c06c7a2b652\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pendingUploadsSql.js\":\"132a11f52eccaeb1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/pluginStateExtensions.js\":\"ea5aeb35451be5bd\",\"/knowledge-medium/pr-preview/pr-1987/src/data/powerSyncLogger.js\":\"9351cadb73a2a95b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/projectorRuntime.js\":\"ec702e58ed7bf8e7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/properties.js\":\"4e21974442cda419\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertiesPage.js\":\"1d4597b555781051\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyChildren.js\":\"6ba8b3fc01b1f790\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionFanout.js\":\"8a376ffec6b8eeb3\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionMetadata.js\":\"cf48a341a8f98a71\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDefinitionRegistry.js\":\"c666cf94a50bf2c9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyDisplayMode.js\":\"00fdd8523417c0e4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertyRowCreation.js\":\"fbd31ef34e48374f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertySchemaCreation.js\":\"6ea465daabd52e5a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/propertySeeds.js\":\"1e27303b1d66d51d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/recentsPage.js\":\"5f1d346380b7e77c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/refTargetComparableProperty.js\":\"959eeeb950d0a841\",\"/knowledge-medium/pr-preview/pr-1987/src/data/referenceBlock.js\":\"52a47ec951e47c08\",\"/knowledge-medium/pr-preview/pr-1987/src/data/rejectedUploads.js\":\"48e81e6731c3972e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/releasePowerSyncConnection.js\":\"29bca00cf8018c76\",\"/knowledge-medium/pr-preview/pr-1987/src/data/repo.js\":\"71221ec7a768c89d\",\"/knowledge-medium/pr-preview/pr-1987/src/data/repoProvider.js\":\"779e0f8a891066d0\",\"/knowledge-medium/pr-preview/pr-1987/src/data/rowProperty.js\":\"01698d27538f2f74\",\"/knowledge-medium/pr-preview/pr-1987/src/data/searchFilter.js\":\"5dc6918f33ea7998\",\"/knowledge-medium/pr-preview/pr-1987/src/data/seedIdentityLedger.js\":\"63b50810956cb4e7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/stateBlocks.js\":\"c4215d3f8221adf6\",\"/knowledge-medium/pr-preview/pr-1987/src/data/structuralEditPolicy.js\":\"9098e0e3faa6d12b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/structuralInsert.js\":\"8a0a8bc91c7a218e\",\"/knowledge-medium/pr-preview/pr-1987/src/data/subtreeDelete.js\":\"639cb57f95dfdb09\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncStreamLock.js\":\"8baa8aa260d240fb\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncedTableSqlRecognizer.js\":\"c8ed8a2c139bf003\",\"/knowledge-medium/pr-preview/pr-1987/src/data/syncedTableWriteGuard.js\":\"14a9f92950195cb7\",\"/knowledge-medium/pr-preview/pr-1987/src/data/targets.js\":\"a6b1ade812f9841c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeColors.js\":\"5c7b918856d1485c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeDefinitionMetadata.js\":\"cb1971db6f94c433\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeDefinitionRegistry.js\":\"f528fee5f0173013\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeExtraction.js\":\"fe9a09661eccc1df\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeInitialValues.js\":\"f7e872bb38bcf942\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typePropertyGroups.js\":\"09a26e484d1dc337\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeSeeds.js\":\"beab12691862ee3b\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typeTagger.js\":\"a809c2d7335a829f\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typedRecords.js\":\"2e7907019c0e19d9\",\"/knowledge-medium/pr-preview/pr-1987/src/data/typesPage.js\":\"fb20b935422777c4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userPrefs.js\":\"fd5f7141ccf649a4\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userSchemasService.js\":\"890f8864e96e2790\",\"/knowledge-medium/pr-preview/pr-1987/src/data/userTypesService.js\":\"6a8a5872a74abc5c\",\"/knowledge-medium/pr-preview/pr-1987/src/data/valuePresetRegistry.js\":\"7ac40f6cddc11b79\",\"/knowledge-medium/pr-preview/pr-1987/src/data/visibleChildren.js\":\"cbe8a970e6848b37\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceConversion.js\":\"1ad138bdaa7c8577\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceFirstSync.js\":\"b2a7c7214e6f6467\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceIdNamespace.js\":\"1984517af5d66314\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaceSchema.js\":\"7baf53f88735e2b1\",\"/knowledge-medium/pr-preview/pr-1987/src/data/workspaces.js\":\"5ab193946ac71fb8\",\"/knowledge-medium/pr-preview/pr-1987/src/data/writeAheadLog.js\":\"2e6291624ef0bd9a\",\"/knowledge-medium/pr-preview/pr-1987/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/BlockPasteShellDecorator.js\":\"6286d142a986811f\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/atTrigger.js\":\"f88924055822a062\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/autocomplete.js\":\"27e39f59049aad9c\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/codeMirrorExtensions.js\":\"2bec947b388ca854\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/contentFlush.js\":\"a9b0351d5c47bb3c\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/defaultInteractions.js\":\"862205c2faaef279\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/editSettleSignal.js\":\"e62b5aa0927f473c\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/insertImage.js\":\"54ea7aacd35fbdb8\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/referenceCompletionRange.js\":\"4fd02c79ffefafae\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/referenceTargetTypes.js\":\"9585f00b3b74004c\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/syntaxContext.js\":\"b97c804bb121fc9d\",\"/knowledge-medium/pr-preview/pr-1987/src/editor/triggerMatch.js\":\"fcc0c468b1a9f1a2\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/AppRuntimeProvider.js\":\"198c41b765cf3b48\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/BlockFocusShellDecorator.js\":\"c976578aaf3de79e\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/ExtensionRenderBoundary.js\":\"916e8f3967e11105\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/PanelContentRecovery.js\":\"a60ffe51edd14204\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/apiCatalog.js\":\"cdbd52bf28cbcafc\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/appRuntimeController.js\":\"9fb72b6a7b385b8a\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/approveExtensionHere.js\":\"ba99716e42381ab2\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/armedCutAppMount.js\":\"d530895088325863\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/batchableKeyedStore.js\":\"7b47babc2c315b2e\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/blockInteraction.js\":\"076be1a14c62969d\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/blockSelectionAction.js\":\"f4ff7b066cd13ec3\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/buildApprovalRecord.js\":\"7b69824640dea381\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/compileExtensionModule.js\":\"bf5ac8e14e96e570\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/compiledModuleCache.js\":\"4fdf065e3556fd94\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/confirmExtensionApproval.js\":\"47aecfa52ffc4f6a\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/continuousGestures.js\":\"acf880f00f04d59c\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/core.js\":\"a54b8f93003e2abd\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/defaultRenderers.js\":\"ad717a5ade0b0b3a\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/definitionFanoutAppMount.js\":\"55d30eff81843506\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dialogAppMount.js\":\"c7e88c074418cdf1\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dynamicExtensionSeeds.js\":\"c36a85d986a5e27b\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/dynamicExtensions.js\":\"84fb28238f773734\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/exampleExtensions.js\":\"703d241399258131\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionApprovalStatus.js\":\"d9a2d13a790f48d7\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionImportPolicy.js\":\"cec340a522ba594e\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLoadErrorToast.js\":\"d6c55c8ef3c29d33\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLoadErrors.js\":\"d775633599c4fb1b\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionLookup.js\":\"474026260d4a38c6\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionToggles.js\":\"03e1d690a2e5a87b\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/extensionUtilitiesCss.js\":\"78a0a31c930b25ac\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/kernelPageDeletionGuard.js\":\"1cfdaabe48258122\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/liveRuntime.js\":\"e5ce4a1c3fbf9ebf\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/normalizeExtensionSource.js\":\"dcb5bf1c66e8c81b\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/openExtensionsSettings.js\":\"e395b10d2aff8f41\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/overridesCache.js\":\"f2f2beff0f76319f\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/pluginIds.js\":\"0a46be8b5d505ac7\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/processorRejectionToast.js\":\"66840c7820d45c12\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/runtimeActions.js\":\"cb4531b2ec314e7a\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/runtimeContext.js\":\"ccf130df69393c55\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/staticAppExtensions.js\":\"7aa65292f729aeed\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/staticDataExtensions.js\":\"7628176bcb5490a3\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/toastAppMount.js\":\"de3112281c2629bc\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/transpileExtension.js\":\"8a43fcf90e5f0d5b\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/useOverrides.js\":\"2a1186fe772f0e53\",\"/knowledge-medium/pr-preview/pr-1987/src/extensions/useShortcutSurfaceActivations.js\":\"a7d5c75375b79cd9\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/discoverToggleTree.js\":\"e811ce32d70730c6\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/facet.js\":\"34e4984fb6d4cce1\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/resolveAppRuntime.js\":\"1649bbecc5964294\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/runtimeEvents.js\":\"9c4ade361b1a3ea3\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/togglable.js\":\"e5ca0deff1ea44e5\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/variantFacet.js\":\"d448bbd92565e3dd\",\"/knowledge-medium/pr-preview/pr-1987/src/facets/verbFacet.js\":\"1a440959a3692e12\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/block.js\":\"d18c3a864f38c718\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/focusedChild.js\":\"cac34751c6fbba3a\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/propertySchemas.js\":\"3f93f1d48409a626\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/typeRegistry.js\":\"2aaddf7550634fcd\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useAncestorCrumbs.js\":\"e588705f0393270a\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useAutocompleteListbox.js\":\"c2dec0b60fbfa2fd\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useDebouncedSearch.js\":\"7fc2dc75db1215b1\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useDebouncedValue.js\":\"3a9e6335be0df921\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useFacetValue.js\":\"0ba899e8850e5a4d\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useIsFocalRender.js\":\"59b36a79ac9ebd0e\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useIsReadOnly.js\":\"2cbc42a2e6da77b9\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useMaterializeBacklog.js\":\"b43733b20d15e0be\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useMinuteClock.js\":\"678cabf760f5c6e5\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/usePanelLayoutProjection.js\":\"0ecad4e65b5f829c\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/usePendingInvitations.js\":\"852a50b78ef09fed\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useRendererRegistry.js\":\"7c3e9ee18c7a49f7\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useRetainedFieldRows.js\":\"4b6e0720c82f0a5e\",\"/knowledge-medium/pr-preview/pr-1987/src/hooks/useWorkspaces.js\":\"24b4ed2c296448da\",\"/knowledge-medium/pr-preview/pr-1987/src/lib/utils.js\":\"caf8d77eec4cc4e7\",\"/knowledge-medium/pr-preview/pr-1987/src/main.js\":\"dd999040edd29507\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/MarkdownImage.js\":\"47bf0f7d4dddc08e\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/blockSeparators.js\":\"391d1d8af3adabbe\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/context.js\":\"a21cce2d3f64e162\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/defaultMarkdownExtension.js\":\"0d30331012dee81a\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/edgeLines.js\":\"74cc9d607f387232\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/extensions.js\":\"2e610427ca6a735f\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/renderMarkdownHtml.js\":\"1d01625be8653eee\",\"/knowledge-medium/pr-preview/pr-1987/src/markdown/sourceSpan.js\":\"f8f9588ca966e9da\",\"/knowledge-medium/pr-preview/pr-1987/src/minimal-editor.js\":\"b6ab0003727caddc\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/armedCut.js\":\"d366995850a224e7\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/captureMediaVerb.js\":\"9b42903650a347c7\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/clipboard.js\":\"256a91230716e1ea\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/decision.js\":\"d00cbc9dc0e06ab8\",\"/knowledge-medium/pr-preview/pr-1987/src/paste/operations.js\":\"b9ea607ca704311e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/account-header/AccountHeaderItem.js\":\"69ffddb2c9b79e42\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/account-header/index.js\":\"f5375e60156d19dc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a0a64bd1851aa26c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/askAgent.js\":\"6b0282afe0ee597f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/askedStore.js\":\"ab36eb38c41f8ca3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f33d009bb26cd741\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/chipState.js\":\"26e5b803d85b8eea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9e79adf28eaab924\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/index.js\":\"6b3cf8203c9d3095\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6c03b182f006526e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/retryAgent.js\":\"63d9add92de1e017\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-dispatch-companion/schema.js\":\"c01f19d95338f60f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/AgentTokensDialog.js\":\"943066f6075f8b12\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/BridgePairingDialog.js\":\"df5ef42a91df6507\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/addMedia.js\":\"e2aee552d9510c77\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/backlinks.js\":\"f22d8d6ebe9f2c54\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/block.js\":\"f66dd8755d2058bd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/context.js\":\"9cffede81ea5e530\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/displayIds.js\":\"ba2d60d1ede34573\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/index.js\":\"798c0c6179d729b1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/outline.js\":\"9fe2c582cd024b4d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/properties.js\":\"91ddc988d6816d99\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/refs.js\":\"7bd0c8a3b9c87698\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"78305c6b46ac5874\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/search.js\":\"548c38f320df2e8a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/shared.js\":\"12ee7c95214031d8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"95fc959ceb5a2ef5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentViews/text.js\":\"fc0b26bdce8bd6bd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/agentWrites.js\":\"c15aee97eab083f7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/authoringCatalog.js\":\"692022d53a4e4d66\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/blockRefTargets.js\":\"9c4eee2a31938a43\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/bridge.js\":\"53d48fb38b465ba1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/bridgeLoop.js\":\"1b1cebf084f16b3e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/changeHistory.js\":\"d322bd5fc07f11fc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/commands.js\":\"0fda86fbdbf30b1d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/commentsCommands.js\":\"71c018f850ced62e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dataExtension.js\":\"7d9894d96c90a8f6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dataModelGuide.js\":\"430e38a0817a5e7d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/dayPropertyInputs.js\":\"a09c9b739d983ebb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/describeRuntime.js\":\"3d885637269bb421\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/extensionLint.js\":\"f8363e5a4e0aab55\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/grainAudit.js\":\"9c8c3acf3be53d0e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/healthCommand.js\":\"505c01391e6e0283\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/index.js\":\"36a06c5da87b91d8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/presetIdentity.js\":\"368207a661240d11\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"11e785586e190cca\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/readMedia.js\":\"f62f7f6320712227\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/schema.js\":\"7a03da8358de5ef9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/serialization.js\":\"64f0649b7450b2a0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/targets.js\":\"eddeb1174b38f965\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/tokens.js\":\"be4bf518908d739c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/watchEvents.js\":\"a0042ea657360ffe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/workspaceGuard.js\":\"6831d045fc4d0f8a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/agent-runtime/writeCommands.js\":\"1756eb71cf915e84\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/AliasCollisionToast.js\":\"40f7acf692e36c5e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/DuplicateNameBanner.js\":\"b6c34d485bb93bb2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/collisionMerge.js\":\"6ff5a5b558f16329\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/dataExtension.js\":\"3d9b91f3c5cc351e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/index.js\":\"c3e3d295b865cfdd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/mergeCollisionAction.js\":\"f3489d5585cb4169\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/pageStyling.js\":\"a6fb0ff421654e1b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/rejectionToast.js\":\"a161d31c3d59e73e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/alias/syncProcessor.js\":\"dc85a67039bbf5b0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/actions.js\":\"01b77170261b9492\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/addComment.js\":\"d50fdcd4cf6c0ca8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/anchor.js\":\"e97bbf9cf3ae5ef7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/anchorState.js\":\"34dcab361cccc0f5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentCard.js\":\"b0b26368f4a96391\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentLinks.js\":\"adc93b45cac3a61c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentMoveActions.js\":\"5e5f053bb71a4c3a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/commentTargetPicker.js\":\"04ffea78b05441d5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/confirmThreadDeletion.js\":\"0fede6f5dc1e1c49\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/container.js\":\"67fe7fb6f1e7206f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/dataExtension.js\":\"dee4bd5394304499\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/deleteComment.js\":\"3f84b9543e453110\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/highlights.js\":\"7edafe892362d34c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/index.js\":\"0abbbca0695965cb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/linkedCommentsPill.js\":\"89259b755642e176\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/margin.js\":\"c9e04ba0f8fa6540\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/marginAnchorLinks.js\":\"7c067629c3236438\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/marginSchema.js\":\"c7067908a0d0a1f3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/newComment.js\":\"cfa79b21cbff7b36\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/placement.js\":\"1d481c950661207d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/queries.js\":\"8efcf171762ca771\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotePosition.js\":\"740bc16bae385138\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotedIn.js\":\"58ed8806e27fe48a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/quotedRange.js\":\"78e53a088a9dd542\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/rangeRefs.js\":\"f0b4fc77c87eed5a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readHighlights.js\":\"8ca207edad34b0c4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readSelection.js\":\"2cae4bd17456dca6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/readSelectionUi.js\":\"15a8a00ea3244abd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/reanchor.js\":\"d37aeb7f7b5f39ae\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/schema.js\":\"245c04b6a834cc23\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/scope.js\":\"528768c630c73003\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/scopeThreads.js\":\"ed74fc93ba2427ed\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/splitRetarget.js\":\"ddeea89c88566706\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/suggestionCard.js\":\"4a8c889d3bb68029\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/suggestions.js\":\"58c4a26ba37ca99c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/summaries.js\":\"49777a141cfe9d16\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/summaryBatch.js\":\"1ba593323b65695b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/surface.js\":\"a48e1a176b64a3cd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/threadNavigation.js\":\"92271b3f8eb7bd6d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/threads.js\":\"945739af49b6204b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/ui.js\":\"040a295016d0d338\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/annotations/uiStore.js\":\"9150130f5eb96da2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/appIntents.js\":\"671a9c909e27a9d0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/confirmSharedContent.js\":\"76eb9474ce8a236a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-intents/index.js\":\"4668b6c95c03907c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-update-prompt/index.js\":\"f83b689b2abbe590\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/app-update-prompt/status.js\":\"0678634f5af244be\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"96e9fe390a4f6864\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaBlockRenderer.js\":\"a6be7b9e8a29ad5b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaDownLaneReplicator.js\":\"474ca8d4b19848b5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/MediaUploadReconciler.js\":\"1e96f321c3e41d61\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetDownLane.js\":\"c9595f06f2594de5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetResolver.js\":\"bb32680f1fd1adbf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/assetUpload.js\":\"9486e7d23a0fc35d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/attachmentCleanerIO.js\":\"1e73f46a54912bd6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ea3e9456b0581a59\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/blobStore.js\":\"2809f268170df14e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/browserMedia.js\":\"8bbb268ce3f2d115\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/byteStore.js\":\"a9f7923d075ceb5b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/cleanerIO.js\":\"1760755a0ed41910\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/cleanupAttachments.js\":\"07b93d17a40d968f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/dataExtension.js\":\"89f02e623dd03a59\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/downLane.js\":\"0a168dcae2610889\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/index.js\":\"3af9a4f80fa32447\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/insertImageContribution.js\":\"8fac3009999e38aa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/laneArming.js\":\"10fe9bca83bc9a1b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/laneLock.js\":\"e1d8dae9f7609b59\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaBlock.js\":\"63360d8eb6cf86c1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaCapture.js\":\"ae095603391e487b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaLanes.js\":\"8f3e6ed6bd853159\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaViewers.js\":\"d6a1c94167e75e42\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/mediaViewersFacet.js\":\"02e8619c201fb60f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/pasteCapture.js\":\"90bfb33d97159ed0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/resolver.js\":\"4805eb62c291b6e9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/retryUploadsAction.js\":\"8265a522bd839a23\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/storagePaths.js\":\"1a69a8e1cd9d0414\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadDrain.js\":\"643e67aa40520aa3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadLaneStatus.js\":\"00b66871463473ba\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadReconcile.js\":\"30b31d485686e641\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadRecovery.js\":\"87677209c1281fa1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/uploadStore.js\":\"6069c6a5c92fb61a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/attachments/useAssetObjectUrl.js\":\"7805e794c7978814\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"6632982af7035c83\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/BacklinksViewSection.js\":\"d8d5a7f3c55a5551\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/facet.js\":\"fd923021225b0e85\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/index.js\":\"657b9a5a2fce0f44\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks-view/prop.js\":\"ea73a83a197486a4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BacklinkFilters.js\":\"cafc5d6f911647a8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"db4c53399e26f36c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/BlockEntry.js\":\"a6bbe2b633e7697b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/LinkedReferences.js\":\"9947e3e3ed333b32\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"fc87966e80814f28\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/dailyNoteDefaults.js\":\"0b0123de9da4d3a1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/dataExtension.js\":\"19039766b063cf20\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/edgeExclusions.js\":\"e314d8e5ab8d9570\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/filterProperty.js\":\"7f6397fcb1c86cf8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/index.js\":\"2bffb18355f6e754\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"50400b2a60d7322d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/applies.js\":\"fac3ca24b7efd57d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/countQuery.js\":\"1c56412ab7ee1bc2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c339325bd59e36a4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/index.js\":\"03cf497c4d577f3d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"dde6c3bc75d95374\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/presentationInvalidation.js\":\"b12aac2cddf40e64\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/propertyEditorOverride.js\":\"861803c12731a5ab\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/propertyFilter.js\":\"5dfbc054aed76e22\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/query.js\":\"e0af8d88278770d2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/resolveFilter.js\":\"6c4a7f300ae0c3ec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/sourceBatch.js\":\"6e18dff05128aec2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/sources.js\":\"3788bc05266c77b5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/useBacklinks.js\":\"78809c575e5ac430\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"1c8cd71ed4cf2cc9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/BirthdayCelebration.js\":\"35174f6639dde9bf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/BirthdayOverlay.js\":\"e0a844bfb4f3670b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/gate.js\":\"0933f605b96a2d35\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/index.js\":\"790d5a0382f55209\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/birthday/wolfTheme.js\":\"7cd3e1e5986929a4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/BlockDragLayer.js\":\"7c8b9fcd900ef050\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/dragController.js\":\"c4bda4fe9737df7c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/dropTarget.js\":\"0f12b0884b0c59d3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/index.js\":\"834b0136768e6cdc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-drag/projection.js\":\"d22354e35e992266\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-info/BlockMetaCard.js\":\"f3c910c4fee4d7f1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-info/index.js\":\"ca48076920ff03f4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/AddTagDialog.js\":\"4d5ee51b9a1701ae\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"d739bdf3dfcebda3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/TagNameIssueHint.js\":\"55371a2bec515783\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/addTagAction.js\":\"6f7b9aa4d403cd5a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/appendTag.js\":\"846631a4a6e69a2d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/config.js\":\"ba796a1f565f0585\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/dataExtension.js\":\"e2a2eee6e3daf94f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/index.js\":\"fecc03ef9486f56f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/block-tagging/propertyEditorOverride.js\":\"f1536e6ecbaeee69\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/BreadcrumbList.js\":\"e273a3da1b230713\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"95fb460349acff91\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/Breadcrumbs.js\":\"00e0f93836f7489c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2f0f2a9758ddfca5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"a37af13e65aea25d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/index.js\":\"17111e11c655c3be\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"6253e3dfd05f4bcd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/CharacterCountItem.js\":\"8044b7efc6eb8769\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b8cf043af20d10cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/actions.js\":\"2244d4335c783727\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/blockType.js\":\"acee4a03826d4a08\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/charCount.js\":\"7802229f617443fa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/dataExtension.js\":\"df997c6bb7ca0ae1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/index.js\":\"3dd927c6ea2a56cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/profiles.js\":\"de1a147cc60bc69d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/properties.js\":\"9cd123782fae5df5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/subtree.js\":\"1889dfc04e4ceb5d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/character-counter/textCounts.js\":\"bfdfe63f5dfdc406\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/colemak-keybindings/index.js\":\"ca9d8bdaa552f0bf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/CommandPalette.js\":\"5e2ea5c504fff0d5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/HeaderItem.js\":\"0d72f7b4ced3db4b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/context.js\":\"5407f854c3f200b0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/index.js\":\"cf2752bb09dbf8c8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/selection.js\":\"7a9544042270b011\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/toggleStore.js\":\"6b297656340b7115\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/command-palette/useCommandPaletteActions.js\":\"c0d4014292e7f4f4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/ContributorBadges.js\":\"503491e3e3aff359\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/ProfilePicture.js\":\"cf9488347b0373a7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/author.js\":\"0a0aa0f487949848\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/codeMirrorExtensions.js\":\"d004b4cce9ebeafc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/dataExtension.js\":\"0f933924a57f3154\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/index.js\":\"b394993f0416b237\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/mentionAutocomplete.js\":\"cc9c438718f6e454\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/processor.js\":\"0d153e85e97a00f6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/profiles.js\":\"012524ff2f23264e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/queries.js\":\"6fc3304550906b8a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/schema.js\":\"c0a0c5735b9bd07c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/contributors/useCommentAuthor.js\":\"cdf4b8f6af823853\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"667c7d182c4dba51\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/followOrigin.js\":\"3e7b46d19e9b3d7a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/index.js\":\"9abdd55bc4a8cfb3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"e164761430121a71\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"f1a41c7be35bfec0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/CalendarGrid.js\":\"e5ed125b49c6101f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DailyNotePicker.js\":\"1e4dbe7a84207841\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"b0fff230889ee989\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateNavDecorator.js\":\"c35e47241cabf706\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DateScrubOverlay.js\":\"f24d2464e6151b2f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DayPropertyControl.js\":\"854d2359d36bd6d1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/DayValueReferenceControl.js\":\"045093db33ac0895\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/HeaderItem.js\":\"a8bba5cb99418308\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/ReschedulePicker.js\":\"20e41954dceebff6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/SpreadDatesDialog.js\":\"3277f08a4874ee09\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/actions.js\":\"c1189e24dcacbe28\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/blockDateAdapter.js\":\"45b3848017614ef5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/calendar.js\":\"37cfba357ccbf2dd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dailyNotes.js\":\"b7ffc5d2f5fcb330\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dataExtension.js\":\"e3d39365b5120b8f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubActions.js\":\"bbd00c9a0b00e06f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubGesture.js\":\"be051e3fe0af41d8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubGestureActions.js\":\"235de4235451b372\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a205d9164200ce67\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dayProperty.js\":\"dc7479742e96e227\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"9b7414396b1bc23f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/deletionGuard.js\":\"70a7f05570acf67b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/dueQuery.js\":\"b142480a3d5861cb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/index.js\":\"7f9279f296ef6535\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/landing.js\":\"3dbf96a1837ffc0f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/localSchema.js\":\"e6cc3b97db51cb86\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/referenceDateAdapter.js\":\"e1346ffc0c084e28\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/rescheduleAction.js\":\"ed6b31c8adbf1ddc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/schema.js\":\"c497266bb67d399b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/spreadBlockDates.js\":\"db31a882e6e7dc67\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/spreadDatesAction.js\":\"ce21be5dc28355bb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/today.js\":\"965d8371d32f317c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"24c9c971a4c0348b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"3838847d515e1864\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/audit.js\":\"971b43b179502db3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/auditAction.js\":\"783a1a7e5def8c8d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/auditRanges.js\":\"cc318398077da134\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/diagnosticsSource.js\":\"b2c6e12afa094c0f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/divergenceScan.js\":\"ecc2f677ec74dbc3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/index.js\":\"ce5bf9449518cb46\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/propertyChildrenChecks.js\":\"6101bb4ab04675d0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/referencesMirror.js\":\"45c0202bba98c4be\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/rowJson.js\":\"73d67ec26e293454\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/schedule.js\":\"965701b214b21335\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/data-integrity/store.js\":\"1f78a2ae6a0f4850\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/action.js\":\"dd31a16ac93e41b8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/index.js\":\"7379cfb1f5d470be\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-maintenance/plugin.js\":\"4ec34c58d36d0293\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"80779459ddece47c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/actions.js\":\"de9b80e4e617e272\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/changeMarker.js\":\"a877964668f5adbc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/diagnostics.js\":\"c41f584ce7ce32fb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/fileSystemAccess.js\":\"6a38b329d901fcd0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/filenames.js\":\"fbeb178b5832724e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/index.js\":\"cbd7a02da6a7cd69\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/mirror.js\":\"f7a874447a1bfa83\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/runLock.js\":\"8e13c964036ab7db\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/runtimeHealth.js\":\"7df3ef657d97daef\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/schedule.js\":\"b347e113fcaf7ed3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/db-mirror/store.js\":\"f4322acb4e1316cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/default-themes/index.js\":\"1264f4fa37ca2398\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/default-themes/themes.js\":\"089b9cd323dd72be\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/diagnostics/facet.js\":\"3f4c90554252b65f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/diagnostics/useDiagnostics.js\":\"3e8126106c1f25f8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/dismissals.js\":\"cade44eda6d3039a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/index.js\":\"e55a957fe603919e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/status.js\":\"b378e1dc036fc4cf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extension-prompts/store.js\":\"0bcfccdd76372d56\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"103e670711004743\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/ExtensionsSettings.js\":\"23a29db289e8c60a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/actions.js\":\"1563cd1da482a32b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/config.js\":\"1d1671566cc68d4e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/dataExtension.js\":\"0e82c7f35691bc18\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/effect.js\":\"96599c47c7857065\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/index.js\":\"da597b51497557b9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/propertyEditorOverride.js\":\"c7d602ede102c557\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extensions-settings/useToggleTree.js\":\"27c52f971747b914\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/ExtractTypeDialog.js\":\"6ec13bb2c392cb93\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ce9b5e49ac1daae2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/PropertyShapePicker.js\":\"be9921bb46559255\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/action.js\":\"f3d81cb45b108395\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/extract-type/index.js\":\"d688b352185bc0bc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/FindReplaceDialog.js\":\"48802c855b882dd4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/HeaderItem.js\":\"cecd612ae5cf9c2e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/dataExtension.js\":\"c70a5d15e8af6753\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/index.js\":\"4f12c1374476ac34\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/search.js\":\"512f6cd0eb539e7d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/toggleStore.js\":\"aabb0f7287240e5a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/LocationPropertyEditor.js\":\"61687f8844244718\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/MapView.js\":\"fc0b05038aa56e72\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/blockTypes.js\":\"320a1708b28f63fe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/codeMirrorExtensions.js\":\"b7de449ddcb84544\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/createOrFindPlace.js\":\"b2165a2c9581ab7b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/currentLocation.js\":\"b00d6b09fd425ebe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/dataExtension.js\":\"3901fb9c1b1977fa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/geoContentDecorator.js\":\"42618ac559eddeb1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/googlePlacesClient.js\":\"b9ee0f8f99ee4c95\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/index.js\":\"bd0cc248c3ea0f15\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/locationsPage.js\":\"d1769bd58c6f25ea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/mapViewport.js\":\"1add7345c10dc0f0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/pickCurrentLocation.js\":\"d7d36a7813fd88ff\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/placeAutocomplete.js\":\"65c17fbbc0b1d867\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/placeNameCollision.js\":\"bb7271e77989aca7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/properties.js\":\"395bce0403229b8c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/propertyEditorOverrides.js\":\"5945e590ac15b39e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/query.js\":\"2c4c7681f9d1a11d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/geo/usePlaceSearch.js\":\"73120b7d416b6e05\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e0d30ebe1e823650\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"31efcaf48aeb4d32\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"702d7ad2a23c742f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/config.js\":\"c66eca9c041a04cb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/dataExtension.js\":\"70c464c6d1a4299b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/facet.js\":\"51098388f2360835\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/grouping.js\":\"d61b57d46dbff4b5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/index.js\":\"7897392a4bb5d8dc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"348454144b708267\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/query.js\":\"fe34683918ec52be\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/resolveConfig.js\":\"72a3069450e1ac7d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"275b42fc16a9e76c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"7bbacce075f555c4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/HtmlDocumentContent.js\":\"0945006e30064979\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/HtmlFrame.js\":\"787628cfbe8f8246\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/actions.js\":\"5594928984674b86\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/blockType.js\":\"2994a2de9ec761f9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/confirmRunScripts.js\":\"43c279f954ab966c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/dataExtension.js\":\"137c36873a820f1f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameAnnotations.js\":\"2ad2bc4718f5b1ad\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameDocument.js\":\"a6c8cd331aaef2c7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/frameTheme.js\":\"b5e5818c013c0d4c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/index.js\":\"5a6d13b80b278fc5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/scriptConsent.js\":\"7d22146c602d3967\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/sourceMap.js\":\"4fc602fe4a393cf5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/html-document/useDocumentScripts.js\":\"8cd0072e72e3aaa3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/index.js\":\"f64f4e0ce6294f6e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/record.js\":\"3334a315e27fab74\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/recordStore.js\":\"1cb842ad804e278c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/responsiveness.js\":\"3c1b4879f7cf2da7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/schedule.js\":\"1d7fff1913954573\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/interaction-metrics/sessionContext.js\":\"cfb10c5cf927f234\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"8c0e5c52b2e38dee\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"80cc28a960670148\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/actions.js\":\"aefa75212f6582de\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/config.js\":\"7e68f74513799636\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/dataExtension.js\":\"478e466790647cc9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/effect.js\":\"ad90f3e31dd37b0a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/index.js\":\"635124f8aaaf5ea1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/keyCapture.js\":\"f53d692e26e65c5b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/overrideStore.js\":\"53edba460b3f82e4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"1829602e595249c6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/HeaderItem.js\":\"a727eba99ed14407\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/LeftSidebar.js\":\"52f566a5f277c149\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/actions.js\":\"244be45dedb2d2e4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/facet.js\":\"aa0bafd222a93ef6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/index.js\":\"c482c1243d10bfb6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/shortcuts.js\":\"560bcf02c1493aa0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/left-sidebar/toggleStore.js\":\"5aff112c8fc319b7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/MergePicker.js\":\"3e52f8e73376d4e8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/index.js\":\"ff022743c911d84e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/mergeAction.js\":\"225ccd6b84fa4a18\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/merge-blocks/strategy.js\":\"0282abb5c1b00c99\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/Button.js\":\"204f71fb022aa869\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"403388381d8ca655\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/defaultItems.js\":\"f0fa7bfd43889acc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/facet.js\":\"9444e984f8ccdd35\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-bottom-nav/index.js\":\"b5ed8bf7ef821467\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"d383ba015e789637\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/actions.js\":\"280d1197a55f5f02\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"847464c8f1970605\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/facet.js\":\"9f61d135acc6a139\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/mobile-keyboard-toolbar/index.js\":\"0f4f459527f74782\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/MoveDestinationPicker.js\":\"51840ee59586c906\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/blockSubtreeMembership.js\":\"83e25d8adf64c46b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/contextMenuItem.js\":\"d1a6db7cea929615\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/index.js\":\"20e4a89606a9ec66\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/moveAction.js\":\"f8d398c06eabd3a1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/moveBlocks.js\":\"993d80c72a911364\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/move-blocks/selectionAfterMove.js\":\"84b48ab516604388\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/TutorialBanner.js\":\"bbb144f950429179\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/action.js\":\"e958b2aab14ae963\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/bannerDismissal.js\":\"f80a1ed0af1c9cb2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/documents/cheatSheet.js\":\"1c3fde93e6b64600\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/index.js\":\"d5f4819552aaa614\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/keys.js\":\"af4004e5a4158926\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/landing.js\":\"0cc0fb288b0443b4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/outline.js\":\"5d90e576c8d4c9d2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/onboarding/seed.js\":\"1f939f0c51bc23a7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/PerfTrendDialog.js\":\"60d32685a80482d8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/analyze.js\":\"50911aa5d6aa837f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/diagnosticsSource.js\":\"2a507850e8f04788\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/index.js\":\"8deeea21968e7bc4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/load.js\":\"734b8c6f682cfc53\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/monitorRun.js\":\"ac5330ed82b1b6d1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/schedule.js\":\"68e7ffc76341d2a7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/series.js\":\"bcee521f67879dc0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/store.js\":\"90e0a3bdba64869e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/trendAction.js\":\"af156d95f6789d54\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/perf-monitor/verdict.js\":\"aaa8a319f77f33c0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/clickToEditAction.js\":\"d509562fedfdf940\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/index.js\":\"9b552a15a9256baa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/plain-outliner/interactions.js\":\"0d6cdb6ca2ba187d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"81741ee8b25d486d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/MigrationGate.js\":\"9d733b7fa7fe57ac\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/MigrationGateDialog.js\":\"51dcc0096562ad0f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/action.js\":\"2cc1c2f42ad435a3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/index.js\":\"9f6eeda601dfd469\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/localRunMessage.js\":\"f92de33d45432170\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/plugin.js\":\"f081a8a7cd107b96\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/progressReport.js\":\"8a9308fcb4de21ce\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/properties-migration/sweepProgress.js\":\"f2f6b0c0b6d8152d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/FieldRowRenderer.js\":\"b871e05890ac0a90\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/ValueRowRenderer.js\":\"5712d73d4ab67dc8\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/actions.js\":\"bcdfbd5ffed4cd11\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/autocomplete.js\":\"cfa5336d5f70593a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/fieldRow.js\":\"40e9608723842d1c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/index.js\":\"3deb811bfd96e218\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/referenceWarning.js\":\"2d278f8968896398\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/valueAutocomplete.js\":\"ebbbe8bfc015ba9e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/property-rows/valueSchema.js\":\"a6f5b2729e38b9aa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/HeaderItem.js\":\"6d11722e9a7422e1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/QuickFind.js\":\"2fb2bd5bf3aa49e1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/index.js\":\"e829c482fdb714d4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/recents.js\":\"2d48d7b95ac740e2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/resultItems.js\":\"43b64e60067536cb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/selection.js\":\"357e8d97874eafed\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/quick-find/toggleStore.js\":\"63e5d1b4842652f2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/HeaderItem.js\":\"bd8b83cc648c2999\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/RecentsPageBlockRenderer.js\":\"7cb5ebf52f367b90\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/grouping.js\":\"3dea4330912c3655\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/index.js\":\"693e3fd6905e7c35\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/recents/target.js\":\"2b0de923c386724d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/codeMirrorExtensions.js\":\"f4e71111afd64b66\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/contentPrefill.js\":\"24d9f1735b73cd8b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/dataExtension.js\":\"4a694f72c07d379a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/index.js\":\"bc4e10bf33921a26\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"2ea15093a4b615fc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/invalidation.js\":\"ec1fe574acdb1496\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/localSchema.js\":\"7547f3040c3535a9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/blockrefs/index.js\":\"7514f8a23ba9a948\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"a3596b0dcb6084a2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/index.js\":\"987239fee392148e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/referenceNode.js\":\"afb084ad9e9e4034\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/remark-reference-occurrences.js\":\"0abfa7309283d158\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9e16aa03c45e8e64\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/index.js\":\"6e8404124bcc2b89\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"0cbbc621a87c8b98\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"44b5c5e51b5dc48a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/mergeRetargetProcessor.js\":\"6c9232ab3fb2d26d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/parseFence.js\":\"f5a149758a2f60cc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referenceParser.js\":\"015f043451737a66\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referenceProjection.js\":\"9cccf57a38523b56\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/referencesProcessor.js\":\"f1e280353627c5b7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/renameProcessor.js\":\"7300f040f5762b2f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/references/spanReplacement.js\":\"e8719b45cf65664d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/htmlToOutline.js\":\"72a7b1c906d4c5f4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/index.js\":\"b9abf55c15c94b7a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/normalizeClipboardDom.js\":\"64445bc639a2c11e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/rich-paste/pasteDecision.js\":\"e9624e33391326f9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/action.js\":\"0e3fc835741f9f3b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/blockIds.js\":\"77ce644a103de0cf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/content.js\":\"f9febc689a232e48\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/effect.js\":\"69ce9d03ab536b64\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/ids.js\":\"65279092164c3a2a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/import.js\":\"4a0005b19214a62e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/index.js\":\"2d76139c49174d1f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/plan.js\":\"290b6c3d597b311a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/plugin.js\":\"255185dccffb0d42\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/promotion.js\":\"20e405c7940737c1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/properties.js\":\"c390353f9745b0bf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/references.js\":\"dc2d60c05350d6eb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/report.js\":\"727c22ae600d4c8e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/roamMemo.js\":\"15bc0e3547a2db19\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/runtime.js\":\"8efeda5661508f21\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/schemaReconciliation.js\":\"2a870fca21b36e6c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/srsMarkers.js\":\"ed94cd4ae2adedc9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/todo.js\":\"020246f7a65aa0be\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/typeCandidates.js\":\"a4534453497e718a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/roam-import/types.js\":\"17d650796da255f0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/search-health/index.js\":\"150111fcf720b972\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/search-health/store.js\":\"c2901dd8be38b297\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/HeaderItem.js\":\"93d67e4bf03ddaed\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"b3a4b91fe178c8f7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/index.js\":\"6ccabd58d7703c2f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/model.js\":\"2c81ea38f1503314\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/toggleStore.js\":\"d00d18dee33e601b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/shortcut-help/useKeyInspector.js\":\"482b9933eb5272bc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"fd223cc394666f3d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/ShellDecorator.js\":\"5d29fd53e1334d80\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/actions.js\":\"fa78786bf759f86a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c68ae3051d7d87e3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/index.js\":\"2902aacdec647c7f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/shell.js\":\"0f4949c173807b28\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/surface.js\":\"408a513a1f45afe1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/spatial-navigation/walker.js\":\"9ac07830ae75ccae\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/RescheduleToast.js\":\"58791af69445ba5d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/dataExtension.js\":\"0f3b2a2f5111caf7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/index.js\":\"070fbfab528cc9c2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/indicator.js\":\"99c95d3d49c358fe\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/moveSrsState.js\":\"156c1a025c685863\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"d4169103137c71ba\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/scheduler.js\":\"8ab3b67fb65f9590\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/schema.js\":\"7c1bb131441f6b1e\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"b10a14403ac460ac\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/srsClipboard.js\":\"90a42a1cf18f459d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"1673a78104d5d804\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/DailyNoteReviewHint.js\":\"1fb7c23e1462833a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/DeckPicker.js\":\"c3e9f8bb80cb637d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewControls.js\":\"952c95683d74acf5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8b741f5ddab1ae6f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/ReviewSession.js\":\"668954f1058b0d22\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/actions.js\":\"7b2239b2f96f66af\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/archive.js\":\"85520844bbfd94b4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/dataExtension.js\":\"a99b7b3000e3a827\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/deck.js\":\"88e44115c3d1a64a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/dueQuery.js\":\"1b06c300523ac4d6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/gradeDecision.js\":\"d39dbd5d20c70fd7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/index.js\":\"cf9d717c44a8651a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/keyHints.js\":\"c13e070f0d173b0b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/reviewCardLayout.js\":\"9ad1b5a381103a2a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/reviewProgress.js\":\"af7c570bade998ec\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/schema.js\":\"d0d7491fb934bb5a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/srs-review/useDueCards.js\":\"bbc760de18241088\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/startup-metrics/index.js\":\"bc053956459c5dab\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/startup-metrics/record.js\":\"825c513826a75306\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/index.js\":\"41e200684cb1693a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/persistenceStatus.js\":\"7981cdf997f9c524\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/storage-persistence/requestAction.js\":\"b21d53a01bd2b8ef\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/TypeChipsDecorator.js\":\"5f2981f422acdf0f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/codeMirrorExtensions.js\":\"beefac321bc2f628\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/index.js\":\"492eeabcbe28ef98\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/supertags/typeAutocomplete.js\":\"0c9f102912c9a267\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"768b8db477100513\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/actions.js\":\"29b14f14a78c6410\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/anchor.js\":\"3ebad90d925d3025\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/events.js\":\"b9e1714fe7a4fcd9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/gestureActions.js\":\"40e23fd20d488136\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/index.js\":\"7a8428bc50946c99\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"24ef6e40cfb02dbd\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/collect.js\":\"ffcde1742a4e59fa\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/index.js\":\"8f105617bb5f5632\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/sync-metrics/record.js\":\"3d2332aae51b1094\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/RejectionDialog.js\":\"f4e7fcf2f8fc21e2\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/SystemStatusHeaderItem.js\":\"db9f2de0a4429b8a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/index.js\":\"cd3393820c93e900\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/model.js\":\"5e5311d8e40a71d5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/queueCounts.js\":\"c9ebcb784fad9a92\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/rejectedHelpers.js\":\"4c596d534245fb67\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/rematerializeAction.js\":\"0bacd2ef9e5e1243\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/system-status/useHysteresis.js\":\"b85e807524c879d0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/ColumnHeaders.js\":\"0520f7f2cddd4681\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/QueryUi.js\":\"fdfe7f45368a54ed\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/TableLayout.js\":\"29a2b77e80b3d287\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/actions.js\":\"b9fa75032c202c7b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/cellEdits.js\":\"8cb52f27cffd7aa7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/childrenViews.js\":\"bf95ccdf9a0926ea\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/columns.js\":\"ef358e814e7c4175\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/controller.js\":\"1f5b1b85df161639\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/convert.js\":\"30d3703473392342\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/dataExtension.js\":\"701e632581d3634d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/index.js\":\"ec110f9fded395a4\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/keys.js\":\"716ea46417786f71\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/model.js\":\"00ebb8e0de74a6e6\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/QueryText.js\":\"fa2c798c0ec5e04a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/backfill.js\":\"538778849588e039\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/completion.js\":\"6855cd11cfe643b1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/format.js\":\"18e85dbb36dd4756\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/parse.js\":\"f435bcb637b53ec7\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/queryValue.js\":\"9f2cc9ffa948e245\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/registrations.js\":\"37f8669643317134\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/query/source.js\":\"84edaaaf6edf4526\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/registry.js\":\"bfc10647f88134d3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/rowGutter.js\":\"8261ff2d28d06e39\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/rowVerbs.js\":\"4e57fe7d7986214c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/schema.js\":\"ba795ec74c857b6a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/tables/sort.js\":\"4099a9beaab7b81c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/effect.js\":\"ffc892fcffa8f9c9\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/index.js\":\"853a7455da65da83\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/theme-toggle/theme.js\":\"6bf7df703b88aa05\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/actions.js\":\"9d015986d2eac6eb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/dataExtension.js\":\"cbfb5cb174e7ebe1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/index.js\":\"066e125c3193aaf3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/todo/schema.js\":\"618f161885ea5f11\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ccce2ffbd6163312\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/actions.js\":\"8191ae43db504e1f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/defaultItems.js\":\"b5a7ae06ed9141db\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/facet.js\":\"52301af2ed82e0f0\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/holdRecognizer.js\":\"6cbcd90779976b7c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/touch-selection/index.js\":\"ebf3a901cd65237d\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/UpdateIndicator.js\":\"b42d2aec5fa1c910\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/index.js\":\"c541d0902bec58f3\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/update-indicator/loadTimes.js\":\"086d4b25bee1ce52\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoNotesRenderer.js\":\"dbf505a1c07ad892\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoPlayerRenderer.js\":\"af56e240bd98bff1\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/VideoTimeStamp.js\":\"c7958ef0ce1477dc\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/actions.js\":\"8ac97301465394eb\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/index.js\":\"83de39809fc39d94\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/markdown.js\":\"33183ce9f80b2016\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/notes.js\":\"b4433d213ddf2edf\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/registry.js\":\"cd0b80dcea85ae76\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/remark-timestamps.js\":\"036becf8ed7c420f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/video-player/view.js\":\"a3b2d6412ceafec5\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/LinkHints.js\":\"c9a4c50187715e4c\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/index.js\":\"c949e6461eafee28\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/model.js\":\"756c2a8f3575ba86\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-link-hints/settings.js\":\"7aec32f0e77a9c75\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/actions.js\":\"e5af6e4e89a1399b\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/index.js\":\"e47936b9e00a1c6a\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/vim-normal-mode/interactions.js\":\"5502de5f60006c4f\",\"/knowledge-medium/pr-preview/pr-1987/src/plugins/workspace-header/index.js\":\"fbf91d627371a804\",\"/knowledge-medium/pr-preview/pr-1987/src/registerServiceWorker.js\":\"57bbf24fac49bde6\",\"/knowledge-medium/pr-preview/pr-1987/src/requestPersistentStorage.js\":\"207e29f76f2c091a\",\"/knowledge-medium/pr-preview/pr-1987/src/services/authRequestDeadline.js\":\"82d5453d44a1e15f\",\"/knowledge-medium/pr-preview/pr-1987/src/services/authStorage.js\":\"d46ce6f433082252\",\"/knowledge-medium/pr-preview/pr-1987/src/services/powersync.js\":\"123579bfcd9122eb\",\"/knowledge-medium/pr-preview/pr-1987/src/services/supabase.js\":\"e6047fb1a55408a4\",\"/knowledge-medium/pr-preview/pr-1987/src/services/uploadErrorClassifier.js\":\"9657c974255f0bb4\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/ActiveContexts.js\":\"137355ee0498c15e\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/HotkeyReconciler.js\":\"6c2896d0c2f2e1e9\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/WipeLocalDataDialog.js\":\"2cd8da2fdb3deb25\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionDispatch.js\":\"dc5c4f299b6335e6\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionKeyHints.js\":\"63afa3ce2a8a898f\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/actionRefItems.js\":\"302f6dd959dec74c\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/applyKeybindingOverrides.js\":\"d54387aa1167b320\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/blockActions.js\":\"7303360f6ad777aa\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/blockMergeGesture.js\":\"7a5ab5b7aabd5b30\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/canonicalizeChord.js\":\"143e04388d96cb17\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/defaultContexts.js\":\"0eb0ada9ab79c09c\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/defaultShortcuts.js\":\"7b6e223edc01d80e\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/effectiveActions.js\":\"a2a42524157cc72f\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/formatChord.js\":\"976bd86f7022b040\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/gestureAction.js\":\"94d2268aab93f78d\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/gestureBinding.js\":\"7ddab5e21fe2c175\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/holdRegistry.js\":\"f64afcb2d296496b\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/keybindingConflicts.js\":\"354ee4b08131f292\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/keybindingOverrides.js\":\"1e42b8d75ff3736b\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/pointerAction.js\":\"1e241c0919e0ce5d\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/resolve.js\":\"3832acabbe55630f\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/runAction.js\":\"e24776a471548229\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/sequenceMatcher.js\":\"6523bcb8e9d005e6\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/types.js\":\"9ec2daa7d854d7d4\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/useActionContext.js\":\"94b0501ed85ee6c2\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/useActionDiscovery.js\":\"04e026c801eb20e5\",\"/knowledge-medium/pr-preview/pr-1987/src/shortcuts/utils.js\":\"228a0149f02db0c7\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/bootStore.js\":\"4e7802002413a513\",\"/knowledge-medium/pr-preview/pr-1987/src/sw/previewDatabases.js\":\"d33c5f55ec5253fe\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/byteTransform.js\":\"3289de3660cf1fa1\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/attachmentCleaner.js\":\"a1fbc678777a7c46\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/attachmentParts.js\":\"0c0a051915c059f6\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/bundleParts.js\":\"026f364e1e60738b\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/bundleRecord.js\":\"20ca541019851b73\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/manifest.js\":\"78fd7be7731eac4d\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/takeBundle.js\":\"e3b483c391aeec0d\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/bundle/verifyBundle.js\":\"fde66d9e6cc9af02\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/cleaningStage.js\":\"babe4d3c2feee6d6\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionKey.js\":\"26027ad1900b056e\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/conversionServer.js\":\"9a38456094d61d79\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/flip.js\":\"4641a1505d82af71\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/flipAttempts.js\":\"ce53b0527c1c424b\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/pages.js\":\"3c1897f99b7ff00e\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/preflight.js\":\"0df73e648951daed\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/reseal.js\":\"746c43ad9ba1cfab\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/runConversion.js\":\"265cdd0542ec8bb6\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/runLock.js\":\"42a8eb7822c08b20\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/sealing.js\":\"842c508dda93597a\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/sealingStage.js\":\"bff9ddb32778b39b\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/stage.js\":\"cd52aeb59531fd6e\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/conversion/verifyReseal.js\":\"8cbe3e687e0c4de0\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/aad.js\":\"d58737aee0d30467\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/aead.js\":\"4908a479ee0a385b\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/base32.js\":\"9c946d6d131d976c\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/base64url.js\":\"2564e217b923d283\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/binaryEnvelope.js\":\"f9586dc7a9ee6696\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/byteAead.js\":\"7a4d825fb1f920b7\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/canary.js\":\"bffc1dc1ef0e5ee4\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/contentHash.js\":\"e07115f82fea614b\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/contentKey.js\":\"1f61c078d2bd8aff\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/derivedIdNamespace.js\":\"6145e9a3cab17426\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/envelope.js\":\"25e0c2a0d36deb80\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/hex.js\":\"0450036834a685c1\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/sha256Hex.js\":\"b14cb6dcb286e33c\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/crypto/workspaceKey.js\":\"9082793299156d21\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/conversionState.js\":\"1192c58548e90e9e\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/createEncryptedWorkspace.js\":\"5ceef379c2b7cfdb\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/pastedKey.js\":\"081f16388b6e69d3\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"256cd112617db9e5\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/flows/upgradeWorkspacePin.js\":\"8d29e67284bca9d7\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/keyStore.js\":\"f84013bbfaf306d4\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/mintWorkspaceKey.js\":\"ae688cda477f689c\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/modePin.js\":\"1c2f1345d577c508\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/openWorkspaceKeys.js\":\"f4ee8bac6136a122\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/resolveWorkspaceEntry.js\":\"32575fdbceda18b7\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/resolver.js\":\"a2d3101164ee8d35\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/keys/workspaceAccess.js\":\"6755e683d68498e2\",\"/knowledge-medium/pr-preview/pr-1987/src/sync/transform.js\":\"46ce5aa6e32c939b\",\"/knowledge-medium/pr-preview/pr-1987/src/themeBootDefaults.js\":\"14a5a4858a847b04\",\"/knowledge-medium/pr-preview/pr-1987/src/types.js\":\"cb2f6e3983847402\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/ClientLocalSettings.js\":\"7b49c13685d3523d\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/abortableSleep.js\":\"7efbbc02f64a44c2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/array.js\":\"1b6cff940ff63406\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/backlinkAutocomplete.js\":\"b2e0a06f1cb3bace\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/blockCrumbs.js\":\"c9f705928db593dc\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/blockrefAutocomplete.js\":\"2f38cc8f8dbf444e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/cadencedIdleJob.js\":\"a609e432278ca540\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/callbackSet.js\":\"b1b37d2618f1ef81\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/clientId.js\":\"d85464db2158eef0\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/codemirror.js\":\"a066f17375d93d4c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/codemirrorCompletion.js\":\"a9466c01f55027a2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/copy.js\":\"078fc193fdbc4f14\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dailyPage.js\":\"6192e90c3ef09eb5\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dbForensics.js\":\"a5ddedf748fb9990\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dbForensicsHooks.js\":\"ff9b7617f4098128\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/deleteBlockThroughUi.js\":\"7a0e9b9c9ea1801b\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dialogs.js\":\"994de8c87575b2cc\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/dom.js\":\"5a87bdfdd5c53802\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/downloadBlob.js\":\"b0ff68cdd4732445\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/drawnWalk.js\":\"9be2166cb2d0987d\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/exportSqliteDb.js\":\"341f457b0e5c5346\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fileSystemAccess.js\":\"c469f91a54c740f7\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/flipSlide.js\":\"53ae9434da496e6f\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fnv1a.js\":\"dd8ca0a2223cfb21\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/formatBytes.js\":\"9278da2516cf20b3\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/fuzzyRank.js\":\"4ef8bc3bd8362ee1\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/idbKeyedStore.js\":\"9484d6d0c77badb2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/idleCallbackPolyfill.js\":\"e459129e5ead76a1\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/keyboardAwareScroll.js\":\"5e6553bab89b885c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/keyboardViewport.js\":\"3b2713fd0e95d890\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/lastWorkspace.js\":\"976c74d41a7d04f3\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutColumns.js\":\"35269ed23b66c04c\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutSessionDom.js\":\"cef49416ce368e17\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/layoutSessionId.js\":\"b3463dcfe105c945\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/linkClickGestures.js\":\"95232ecc7398f5dd\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/linkTargetAutocomplete.js\":\"fba60dedb6d819a4\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/localDbCorruption.js\":\"8d963bd9bfd32d0e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/localDbRecovery.js\":\"2a25541f62ab47cc\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/markdownParser.js\":\"c4f6a87d83ff4825\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/memoize.js\":\"e033d7ba6dffb5fa\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/nameFieldCommit.js\":\"06c4b4323c70f2b4\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/nameList.js\":\"057b61be74bc3fcd\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/navigation.js\":\"734fb9b926d83e61\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/omnilinerNamespace.js\":\"0fd1c2039f441f21\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/opfsPageScan.js\":\"49768776a8617376\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelClearance.js\":\"4975e18363329676\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelHistory.js\":\"4823e1281fbc5e5b\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelLanes.js\":\"9702f7c9326b9d07\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelLayoutProjection.js\":\"7bc77cb7df3fbe12\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelScrollAnchor.js\":\"a5de90316b3f84c8\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/panelUrlFlags.js\":\"cce2814bae46dae4\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/platform.js\":\"8fc769c092452ca0\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/pluralize.js\":\"0bf2a3963da2cb38\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyCreation.js\":\"70440f830e044f30\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyNavigation.js\":\"784dd0f9b377edcb\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/propertyValueContext.js\":\"8e09e9ae1dc4fc3e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/react.js\":\"d568e7f298104e64\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/relativeDate.js\":\"ea6e873f9ece55e5\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/relativeTime.js\":\"7579b5c4370e7835\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/renderScope.js\":\"98e1c31fda198952\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/resolvedThenable.js\":\"deccc93a4de20ba7\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/routing.js\":\"064c7863b4209844\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/safeMode.js\":\"31efcea5ad5d3b72\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/scheduleIdle.js\":\"4dffeee3b0fd1b34\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/screenWakeLock.js\":\"030e72c75365b1f1\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/selection.js\":\"33a3a043c2409bc3\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/softKeyboardGrab.js\":\"bc28732f306e75eb\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/startupTimeline.js\":\"1c7409a52b9b8f9b\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/state.js\":\"bbf0256f4cfd4cad\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/string.js\":\"b89654e3d0195392\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/surfaceZoom.js\":\"386f863cd5db4ac2\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/time.js\":\"777698f10551ec3e\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/toast.js\":\"42a3d23779657b18\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/toggleStore.js\":\"3782796965da9235\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/untilStopped.js\":\"9f831b9d9ebde957\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/userActivity.js\":\"6075bf4b67555ba6\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/viewTransition.js\":\"df59d53017e09352\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/viewport.js\":\"1834ec24fc6c2077\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/webLock.js\":\"d49f87e07043f9a9\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/workspaceRecovery.js\":\"dfed428668216a11\",\"/knowledge-medium/pr-preview/pr-1987/src/utils/workspaceSnapshotStore.js\":\"8b331318369609db\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-compiler-runtime.js\":\"bfe9e8954b4a3427\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-client.js\":\"66ddcd45615ee0ba\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-server-edge.js\":\"09395deea22aecb6\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-server.js\":\"a1620f6b813628c7\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-static-edge.js\":\"c97b3bd9d0ec1f46\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-static.js\":\"a7e64274b4f6be06\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom-test-utils.js\":\"5fa24e1ac066e3a8\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-dom.js\":\"cd0deeb3c70226f7\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react-jsx-runtime.js\":\"3efd22207f6fefcf\",\"/knowledge-medium/pr-preview/pr-1987/src/vendor/react.js\":\"e953564050c23cb2\",\"/knowledge-medium/pr-preview/pr-1987/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-1987/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-1987/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

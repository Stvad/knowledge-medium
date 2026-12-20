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
		buildId: "1745d5558d7a-97420096",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/\":\"12fd40c57e4dd29a\",\"/knowledge-medium/pr-preview/pr-507/index.html\":\"12fd40c57e4dd29a\",\"/knowledge-medium/pr-preview/pr-507/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-507/assets/FacadeVFS-HlBkoPE1.js\":\"abb1fc60e8d0bf15\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSCoopSyncVFS-BTxNXBoo.js\":\"41a5fdeac495a17f\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSWriteAheadVFS-CiVRkXPy.js\":\"e30249401df66dab\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-3vra9t17.js\":\"740d30edb5d23e9d\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-BF_A8o3p.js\":\"eb53fe0dd39816f5\",\"/knowledge-medium/pr-preview/pr-507/assets/worker-D2wkgaAM.js\":\"e9357fa44c821009\",\"/knowledge-medium/pr-preview/pr-507/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/pr-preview/pr-507/chunks/app-BWal-Zp3.js\":\"a904d29ac6f604ca\",\"/knowledge-medium/pr-preview/pr-507/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/pr-preview/pr-507/index.js\":\"0f962be336e1a256\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-507/assets/AccessHandlePoolVFS-v-tOVLKz.js\":\"1408a28d40bf4678\",\"/knowledge-medium/pr-preview/pr-507/assets/IDBBatchAtomicVFS-B8J4oErg.js\":\"30e4e14c34f3cb63\",\"/knowledge-medium/pr-preview/pr-507/assets/MemoryVFS-DCZHqwuS.js\":\"03ed463a3841b6e7\",\"/knowledge-medium/pr-preview/pr-507/assets/SimpleOpfsFileSystem-B8BMz0-w.js\":\"e3d14b9ebf53aa14\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-IePrUDTr.js\":\"49289f3ec1984af1\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-Bc57w5F3.js\":\"3270a120332d0595\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/pr-preview/pr-507/chunks/AccessHandlePoolVFS-BbcrUheE.js\":\"108881838d577187\",\"/knowledge-medium/pr-preview/pr-507/chunks/FacadeVFS-CWMC9ROJ.js\":\"a2123331ab1ee5c5\",\"/knowledge-medium/pr-preview/pr-507/chunks/IDBBatchAtomicVFS-BX5LIoAG.js\":\"fb4c7451eb00425e\",\"/knowledge-medium/pr-preview/pr-507/chunks/MemoryVFS-DQ4FnNJw.js\":\"133d5727182b2b07\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSCoopSyncVFS-BgSu9aDG.js\":\"e4ba8b8b3c2415b4\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSWriteAheadVFS-HkxzJVma.js\":\"76d1fb055e729ce1\",\"/knowledge-medium/pr-preview/pr-507/chunks/Preview-B1JNu1-N.js\":\"c5dead943092f3f6\",\"/knowledge-medium/pr-preview/pr-507/chunks/SimpleOpfsFileSystem-BjILUf-T.js\":\"12c897019079c327\",\"/knowledge-medium/pr-preview/pr-507/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/pr-preview/pr-507/chunks/card-DhEKxunv.js\":\"896267dda0964eae\",\"/knowledge-medium/pr-preview/pr-507/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-lR3kHa4e.js\":\"10ae43b5d6af409c\",\"/knowledge-medium/pr-preview/pr-507/chunks/freezeExtensionImports-BcZeRG8O.js\":\"144dd04cb3f5aa0c\",\"/knowledge-medium/pr-preview/pr-507/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/pr-preview/pr-507/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-BJGWO551.js\":\"2b416d0d58700909\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-async-eqGwUt44.js\":\"29e1dded544d723e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BP7iubyT.js\":\"67fd97eb0750fac1\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BkgFphw2.js\":\"9e97444ddf699be9\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-D9doK7Kl.js\":\"5990f70e044e186c\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DBz4v18r.js\":\"f5450510f496219e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DWjRUC2B.js\":\"6295628b7b573dbd\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-RsFEsjRD.js\":\"4d86f46c59985360\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-SPa8RalA.js\":\"d0fb55958f89f0ec\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server-legacy.browser.production-BGUCDs6I.js\":\"2abe1513d69e25b8\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.browser.production-De-J3Mjp.js\":\"b7e8a762dbeabd0b\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.edge.production-D1-ocwyj.js\":\"be4c3123ff3178f3\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-t1lagEkq.js\":\"63cbd4c8c3ef4afb\",\"/knowledge-medium/pr-preview/pr-507/chunks/server.browser-DgkqemMg.js\":\"6f078f29eb98f57d\",\"/knowledge-medium/pr-preview/pr-507/chunks/textarea-Ca4dmVQ0.js\":\"74a78cfecb5ec4c1\",\"/knowledge-medium/pr-preview/pr-507/chunks/ui-85AjCBJS.js\":\"8385090d8531b39b\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-CsXRlXYY.js\":\"8c5b5244a7062778\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-async-Djy41Vm5.js\":\"943e86c20abb023e\",\"/knowledge-medium/pr-preview/pr-507/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/pr-preview/pr-507/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/src/App.js\":\"7022cf5ebd289886\",\"/knowledge-medium/pr-preview/pr-507/src/appUpdate.js\":\"3d38429822135e91\",\"/knowledge-medium/pr-preview/pr-507/src/appVersion.js\":\"c5e8ab1e1c605db0\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/initialLayout.js\":\"e5496a708f6d4c6b\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/openWorkspaceData.js\":\"203e45f3e28cb242\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/resolveWorkspace.js\":\"e1f0ae814aa2a9bb\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/workspaceBootstrap.js\":\"c88c531c8f670be9\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockComponent.js\":\"bbfd70e84d2ecfed\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockCrumbs.js\":\"45331613cc85c25d\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockEditor.js\":\"d0707f661c256c5d\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockLoadingPlaceholder.js\":\"5f51b4f0b793b1d2\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockProperties.js\":\"b0cee054887b42c2\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockSearchPicker.js\":\"6a809273f7adb2a7\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConfirmBulkDeleteDialog.js\":\"949620d6b40a3acd\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConsentDialog.js\":\"87f8270d787eb291\",\"/knowledge-medium/pr-preview/pr-507/src/components/DividerHandle.js\":\"5004ceb0fbcb780a\",\"/knowledge-medium/pr-preview/pr-507/src/components/DraftEditor.js\":\"bdea75f636259fae\",\"/knowledge-medium/pr-preview/pr-507/src/components/GutterPill.js\":\"806409281ecd1828\",\"/knowledge-medium/pr-preview/pr-507/src/components/Header.js\":\"6ceb77b8da3d4d2d\",\"/knowledge-medium/pr-preview/pr-507/src/components/LazyBlockComponent.js\":\"5550c234a63f5ee6\",\"/knowledge-medium/pr-preview/pr-507/src/components/Login.js\":\"0d2fed32fb46f46d\",\"/knowledge-medium/pr-preview/pr-507/src/components/SourceReview.js\":\"b117867276cbb05a\",\"/knowledge-medium/pr-preview/pr-507/src/components/ZoomableSurface.js\":\"db475c7b5d9a609b\",\"/knowledge-medium/pr-preview/pr-507/src/components/editModeKeepalive.js\":\"8e3aa1102a4925cc\",\"/knowledge-medium/pr-preview/pr-507/src/components/hiddenCharacters.js\":\"8b6dc2785cfe3249\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyDisplay/PropertyDisplayScope.js\":\"6d459a4b8c39e56b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"37fc8eb4c2d0e9a9\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefPropertyEditor.js\":\"bf7713ffd9142a44\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefTargetTypePicker.js\":\"cb553d51663a8397\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/SelectPropertyEditor.js\":\"5b1154e55e094267\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/TypesPropertyEditor.js\":\"2cbd2eaffdb06e0c\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/defaults.js\":\"bfb0da166d658190\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/kernelValuePresets.js\":\"58f83836dc5f8b57\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/selectablePresets.js\":\"65bd4271342d88e2\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/typesPropertyUi.js\":\"301da4646a0417a3\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/AddPropertyForm.js\":\"17bb65f4c35a1c5f\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyPicker.js\":\"275ceafaf1d80f6e\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyRow.js\":\"33baa25d66f5bb53\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/Rows.js\":\"b1c2be96dfff324d\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/actions.js\":\"acea0a77fdb8655c\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/declarationOnly.js\":\"7a82c5049304b2fd\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/layout.js\":\"1a7fe0e1fb4ce99a\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/model.js\":\"bf09375b8d3e33dc\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapeUi.js\":\"eab83296f6d0944b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapes.js\":\"2897d2c7ea063dfc\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/usePropertyEditingActivation.js\":\"d2bfa8f8baaf4ebf\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/visibility.js\":\"a2fc36ddfc607f0e\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanelSections.js\":\"06bf7dd98b1b8818\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockEmbed.js\":\"f965e548dafbfa5b\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockLink.js\":\"b7e4d6b9fa332c3e\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockRef.js\":\"03c52ffb1f608d53\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/CompactReferenceLink.js\":\"19789ca169415bb9\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/ReferenceLink.js\":\"f5eada9da887b754\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuard.js\":\"24037b1f703e2d4d\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuardContext.js\":\"83e17f6c2a7bb795\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/linkInteraction.js\":\"99107f756da4c6e7\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/referenceLayout.js\":\"f5e59e9aa7fdb6aa\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/useBlockRefAncestors.js\":\"e54252b389d3fcf1\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockGutter.js\":\"4f4fd153c02fea9b\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockInfoDialog.js\":\"bc49997ef90e0231\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockReadText.js\":\"26de1de1d538d2a4\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockTypeBlockRenderer.js\":\"0d2a456080ce6654\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BulletHoverCard.js\":\"c3ce37c15e8041fc\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorContentRenderer.js\":\"7c08b54631617399\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"72daee03dc01339f\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ColumnResizeHandles.js\":\"cff2dd1a53f480dc\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"87293549c86ab73f\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/DefaultBlockRenderer.js\":\"d895c45c21148dc1\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/LayoutRenderer.js\":\"73552ad4751857d4\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MarkdownContentRenderer.js\":\"0a72af65b40fab67\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MissingDataRenderer.js\":\"4e14cc7bd74a3392\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PanelRenderer.js\":\"a3864ecc99a50284\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ac312190752e2c8d\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/TopLevelRenderer.js\":\"d6547d5a1b3b4b60\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockGutterMode.js\":\"2437523ab0494f2a\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockTitleText.js\":\"c06fef1c22ce1b4e\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/layoutRootContext.js\":\"17127eccab2ed216\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/TypeChip.js\":\"83b25fa2fa54d1de\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/chipStyle.js\":\"4030363caef9d3ba\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/anchored-floating.js\":\"f3ff839c6b81ef25\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/button.js\":\"f5af918b683363be\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/card.js\":\"9db4fc0f689baafa\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/checkbox.js\":\"348c74778f9f4195\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/collapsible.js\":\"41316f0af3757671\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/command.js\":\"e3fc7dcf19f30d05\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/context-menu.js\":\"d5bf65357f208703\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dialog.js\":\"17ac3d6eaaa0762b\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dropdown-menu.js\":\"b9617e554394e48e\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/floating-listbox.js\":\"3f808178b95a7bab\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/index.js\":\"97976ceab033683c\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/input.js\":\"63e8bd73e2455a1f\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/kbd.js\":\"2e494e947c3389a0\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/label.js\":\"2a90483495c9f644\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/textarea.js\":\"ae2eca4f6e0ed043\",\"/knowledge-medium/pr-preview/pr-507/src/components/useEditModeYieldKeepalive.js\":\"131dafd0138cf9e5\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/BootFallback.js\":\"3ac8c1d7c6043ab3\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/FocusedRowLazyMount.js\":\"63d0cdd4b7c6d72b\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LazyViewportMount.js\":\"1cb32782ef3100c3\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LocalDbCorruptionFallback.js\":\"bbae09b78854da94\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/error.js\":\"59154f46c83b1bc2\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/lazyMountRegistry.js\":\"2559c300b452d6f9\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/suspense.js\":\"a6c65a57380494b2\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/CreateWorkspaceDialog.js\":\"e4da976aac6cceb1\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/PendingInvitations.js\":\"8ed57e5ee845a7a5\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/SyncProgress.js\":\"90e992252cff1f41\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/UnlockProgress.js\":\"cb8d8128d7717c5d\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceKeyGate.js\":\"ae113df5f47a4b9f\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSettingsDialog.js\":\"ed00409aa752a7a7\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSwitcher.js\":\"9433695d0310b2a6\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSyncGate.js\":\"88103b36427af1b7\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlow.js\":\"689b3984e7f448f4\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlowHost.js\":\"c3970d31641e0eca\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/EncryptionSection.js\":\"edfed69c6aa88064\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/attachmentPrompts.js\":\"a9e59d59a543a5c7\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/bundleFolderPrompts.js\":\"363c380fb685de8c\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowDeps.js\":\"4d07c7bc7cb8940c\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowStore.js\":\"d205be3aea31af8b\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/flowUi.js\":\"b41affbe0e488264\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/useConversionRun.js\":\"34c32d727b221f40\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/keyUi.js\":\"ca72ceb745d02714\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnKeyLoss.js\":\"5433f225b641e4f1\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnServerE2ee.js\":\"1fd7116486f69525\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/workspaceUnlocked.js\":\"fc938d56aa38bb57\",\"/knowledge-medium/pr-preview/pr-507/src/context/backgroundSubtree.js\":\"a4c191c19f6cc88b\",\"/knowledge-medium/pr-preview/pr-507/src/context/block.js\":\"db1f848431d2cdf6\",\"/knowledge-medium/pr-preview/pr-507/src/context/layoutWsContext.js\":\"225dd02a100ed129\",\"/knowledge-medium/pr-preview/pr-507/src/context/propertyDisplay.js\":\"ac21573c71076a0a\",\"/knowledge-medium/pr-preview/pr-507/src/context/repo.js\":\"98f46c0f8ce5feec\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasClaim.js\":\"5c57279ae200ccd8\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasSeatNamespace.js\":\"deb27543ba33eb77\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockData.js\":\"cc41cefbda8a5e85\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockType.js\":\"2857e2196d806689\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/changeScope.js\":\"ee5975daeb4f4f44\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/codecs.js\":\"f0ccaa1fbaa34b8d\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/derivedData.js\":\"60f6ab85f710f4a8\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/errors.js\":\"0db2cbc558b5fcf6\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/events.js\":\"ac70d78356ed5a98\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/handle.js\":\"96fdb1848a450554\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/index.js\":\"b3eb989efbeb05ab\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/mutator.js\":\"bd9d7cc2b0398296\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/processor.js\":\"4ab77a8d63a8daab\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/propertySchema.js\":\"e43ec35bbd83eda4\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/query.js\":\"3c9392905d6d3db3\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/sameTxProcessor.js\":\"8175fd905cc78aa3\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/schema.js\":\"96fdb1848a450554\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/tx.js\":\"96fdb1848a450554\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/typedBlockQuery.js\":\"606705bea00dbf0e\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/user.js\":\"92c57f1d2dfaa3b7\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresetCore.js\":\"b8f0a57e23ea36b6\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresets.js\":\"79b9bd21aad914ce\",\"/knowledge-medium/pr-preview/pr-507/src/data/attachmentCleanerIOVerb.js\":\"57da1cdfe931b723\",\"/knowledge-medium/pr-preview/pr-507/src/data/block.js\":\"2b44d7b1223ce75e\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockCache.js\":\"f92e51c967c8f273\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockId.js\":\"33b911eb280e7be7\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockLiveness.js\":\"7462512c90cec63f\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockMerge.js\":\"71bb134df2acc23d\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockSchema.js\":\"9bd217f544f88c4c\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypeLookup.js\":\"81c9f892bfa8dc3b\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypes.js\":\"5fd3e5c386098de4\",\"/knowledge-medium/pr-preview/pr-507/src/data/childrenView.js\":\"864fb135acf82434\",\"/knowledge-medium/pr-preview/pr-507/src/data/clientContext.js\":\"6916da159bdaa2d8\",\"/knowledge-medium/pr-preview/pr-507/src/data/dbFileSiblings.js\":\"9d4bade65d98c30d\",\"/knowledge-medium/pr-preview/pr-507/src/data/definitionSeeds.js\":\"e83e7a28d6a2dc74\",\"/knowledge-medium/pr-preview/pr-507/src/data/derivedIds.js\":\"cc9b923b2a631eab\",\"/knowledge-medium/pr-preview/pr-507/src/data/drawnSubtree.js\":\"08f37200129ffcab\",\"/knowledge-medium/pr-preview/pr-507/src/data/facetBridge.js\":\"82d0c575d8580b31\",\"/knowledge-medium/pr-preview/pr-507/src/data/facets.js\":\"0a92e2e2d294970a\",\"/knowledge-medium/pr-preview/pr-507/src/data/globalState.js\":\"fc29aa1fe04dddd2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/aliasClaimRederiveProcessor.js\":\"cea4432e803e91ef\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/ancestorBatch.js\":\"257e183aa3a176d3\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/blockTypeTypeifyProcessor.js\":\"1b900df38875ae09\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/clientSchema.js\":\"19de0c8f9d22f097\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/commitPipeline.js\":\"326b526209f68335\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/devAssertions.js\":\"601289901d2ec109\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/firstSync.js\":\"71ca98a8a8d63869\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/freshInitialLoad.js\":\"cdfbd366cec6b8a4\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/graphBackfillClaim.js\":\"64d19ce505f27e23\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/handleStore.js\":\"dabd941605c3a941\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/idleMarkerJobs.js\":\"bb8c339cba14d7d6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initialDownload.js\":\"704c2de6e7bb1cdf\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initializeClientDatabase.js\":\"2a3fa87acb5ae890\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/jsonCanonical.js\":\"33854ca06fbc821c\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelInvalidation.js\":\"bdee992c8cfe63f6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelProcessors.js\":\"7878b510bb275eda\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelQueries.js\":\"babb72521e6c3755\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/mergeTypeMembershipProcessor.js\":\"e2389b84d284610e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/normalizeReferencesProcessor.js\":\"466b476a9be8c658\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/paneInteractionInvalidation.js\":\"a92be48fc4c08091\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/poolInstrumentation.js\":\"2fb3e8ed83e63cb2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/processorRunner.js\":\"04b3565dd12bd88a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyCellBackfill.js\":\"9ddf449f57bcf49c\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildMint.js\":\"28ed3077039f6584\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildrenProcessor.js\":\"834a742decb4a9c7\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionChangeProcessor.js\":\"a01780caf1164baf\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionSynthesis.js\":\"68a3fb7f59847ca5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyEditRefusal.js\":\"f94a6f455df00fed\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyKeyScan.js\":\"5541a7e0f29eecdc\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertySchemaResolution.js\":\"f64ce27973532b51\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyValueEdits.js\":\"7cd5d98e0b76a482\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/raiseProtocol.js\":\"30d2deaf37d66201\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readBatch.js\":\"84eda1f1bd47d7e7\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readerCatchUp.js\":\"b76e3efdeab0f06b\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/refProjection.js\":\"78f604c6db09a40f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetLookups.js\":\"9ebb696a1e33c86b\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetProcessor.js\":\"bd1d3bc7e3969a42\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/replayMerge.js\":\"9e6308736ad1306c\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/sqlBinds.js\":\"461b5b086aad6534\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7ec51cef2d240a4e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/arrivalProcessors.js\":\"7aba4591b66565e8\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/invalidate.js\":\"4ffc397070bbf4f3\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/materialize.js\":\"ad1ecca968a05d9c\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/observer.js\":\"067e8c6072f94724\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/reconcile.js\":\"5fc31404940afa7d\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/timingMetrics.js\":\"8da47fdfe46b8ded\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/treeQueries.js\":\"463037a032dc4b97\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txEngine.js\":\"1c22021fa3d6198f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txSnapshots.js\":\"0d1d3eb2ba89218a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/typedBlockQuery.js\":\"cf17f3164bab1711\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/undoManager.js\":\"cab199c812069ce8\",\"/knowledge-medium/pr-preview/pr-507/src/data/invalidation.js\":\"c9f0190d5aef6169\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelDataExtension.js\":\"c53bf6efad40d8b7\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelPage.js\":\"1d3f19ead84d58f6\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelValuePresetCores.js\":\"aaf70bd7958e95c4\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbCorruptionSignal.js\":\"d6648f89aa918fd4\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbStorage.js\":\"fb784c1a38b571d3\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbVfs.js\":\"20503e70c923e2ad\",\"/knowledge-medium/pr-preview/pr-507/src/data/localSchema.js\":\"e5f1523e1b6923e1\",\"/knowledge-medium/pr-preview/pr-507/src/data/maintenance.js\":\"5e308ae4a9b85a5a\",\"/knowledge-medium/pr-preview/pr-507/src/data/mergeProperties.js\":\"a119d9fa1b64bc21\",\"/knowledge-medium/pr-preview/pr-507/src/data/metricsConsoleHook.js\":\"40956fd043d681fa\",\"/knowledge-medium/pr-preview/pr-507/src/data/migrationsPage.js\":\"dc05ea53e812574c\",\"/knowledge-medium/pr-preview/pr-507/src/data/mutators.js\":\"9dc0a1616c9b90b5\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKey.js\":\"1449570d36286041\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKeyPlacement.js\":\"32ff8a7aebcb72f2\",\"/knowledge-medium/pr-preview/pr-507/src/data/outlineSurface.js\":\"e61b53d72a4d8461\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingEditorContent.js\":\"ea33c8de1f59f77f\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingUploadsSql.js\":\"82b2aff5ffe96bf0\",\"/knowledge-medium/pr-preview/pr-507/src/data/pluginStateExtensions.js\":\"d5e3bd03325bbd61\",\"/knowledge-medium/pr-preview/pr-507/src/data/powerSyncLogger.js\":\"779f0010d6dceeb7\",\"/knowledge-medium/pr-preview/pr-507/src/data/projectorRuntime.js\":\"e2f35c4483801fd6\",\"/knowledge-medium/pr-preview/pr-507/src/data/properties.js\":\"e46824ad5c195375\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertiesPage.js\":\"7230da961e6c175e\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyChildren.js\":\"ee806da6fac93dba\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionFanout.js\":\"e55a244804a589aa\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionMetadata.js\":\"76aceec756baa8f4\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionRegistry.js\":\"3aca176eb4a926f4\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDisplayMode.js\":\"f2cc3cbad7c9ad26\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyRowCreation.js\":\"80d909715868bd42\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySchemaCreation.js\":\"155c5ab779f5fdcf\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySeeds.js\":\"ba71628e4cafb3ed\",\"/knowledge-medium/pr-preview/pr-507/src/data/recentsPage.js\":\"6d0d23bd6105e90a\",\"/knowledge-medium/pr-preview/pr-507/src/data/refTargetComparableProperty.js\":\"0a91c3ac88817f6c\",\"/knowledge-medium/pr-preview/pr-507/src/data/referenceBlock.js\":\"c78a55c0ed8a2b2c\",\"/knowledge-medium/pr-preview/pr-507/src/data/rejectedUploads.js\":\"dcb910b0d012bf90\",\"/knowledge-medium/pr-preview/pr-507/src/data/releasePowerSyncConnection.js\":\"e189917c294dfbfc\",\"/knowledge-medium/pr-preview/pr-507/src/data/repo.js\":\"b242914bba0c1e47\",\"/knowledge-medium/pr-preview/pr-507/src/data/repoProvider.js\":\"129e6721d2cc0325\",\"/knowledge-medium/pr-preview/pr-507/src/data/rowProperty.js\":\"02014ba7c0a74bf0\",\"/knowledge-medium/pr-preview/pr-507/src/data/searchFilter.js\":\"ba0d6121d57d4866\",\"/knowledge-medium/pr-preview/pr-507/src/data/seedIdentityLedger.js\":\"4302501e08af8c95\",\"/knowledge-medium/pr-preview/pr-507/src/data/stateBlocks.js\":\"d9ba3c2eb998087d\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralEditPolicy.js\":\"44a20f508f5d4f0c\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralInsert.js\":\"c1ee61d828431548\",\"/knowledge-medium/pr-preview/pr-507/src/data/subtreeDelete.js\":\"15e7746dc46ee8b7\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncStreamLock.js\":\"a5d987e14f949180\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableSqlRecognizer.js\":\"a50116bec7fb4d8e\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableWriteGuard.js\":\"ba008b661b393a79\",\"/knowledge-medium/pr-preview/pr-507/src/data/targets.js\":\"323d552851fae65b\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeColors.js\":\"a11b88a4c77d2bb2\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionMetadata.js\":\"ec3aa5ce945b4a1b\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionRegistry.js\":\"9d25ce77e82f51a1\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeExtraction.js\":\"c31bda4c7074218d\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeInitialValues.js\":\"a48378994d228a04\",\"/knowledge-medium/pr-preview/pr-507/src/data/typePropertyGroups.js\":\"dfb055cfd352336c\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeSeeds.js\":\"1671f9344a30de64\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeTagger.js\":\"84e4042955754f43\",\"/knowledge-medium/pr-preview/pr-507/src/data/typedRecords.js\":\"94323e43406a9b95\",\"/knowledge-medium/pr-preview/pr-507/src/data/typesPage.js\":\"50cfc1abeb3d5912\",\"/knowledge-medium/pr-preview/pr-507/src/data/userPrefs.js\":\"bca6e17868f655d2\",\"/knowledge-medium/pr-preview/pr-507/src/data/userSchemasService.js\":\"dbf343839ba8f72d\",\"/knowledge-medium/pr-preview/pr-507/src/data/userTypesService.js\":\"1ccd7a1777b9b45f\",\"/knowledge-medium/pr-preview/pr-507/src/data/valuePresetRegistry.js\":\"fa21af89e9c19c3a\",\"/knowledge-medium/pr-preview/pr-507/src/data/visibleChildren.js\":\"fa20f6e537b8f33c\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceConversion.js\":\"61e780f56bb0eb9c\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceFirstSync.js\":\"998ac86b23a5913f\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceIdNamespace.js\":\"feac2e831bafd5f9\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceSchema.js\":\"a5e713ec184b0abd\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaces.js\":\"7509f6f22f4d2932\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadLog.js\":\"ce41fa14b6c01d63\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-507/src/editor/BlockPasteShellDecorator.js\":\"fee94d5d26051978\",\"/knowledge-medium/pr-preview/pr-507/src/editor/atTrigger.js\":\"5a2134d2b04fae40\",\"/knowledge-medium/pr-preview/pr-507/src/editor/autocomplete.js\":\"a92c9a9d80f12f7a\",\"/knowledge-medium/pr-preview/pr-507/src/editor/codeMirrorExtensions.js\":\"e8ffbb50a6d4119b\",\"/knowledge-medium/pr-preview/pr-507/src/editor/contentFlush.js\":\"06e91d79add3688f\",\"/knowledge-medium/pr-preview/pr-507/src/editor/defaultInteractions.js\":\"925d0e2ceef3d58d\",\"/knowledge-medium/pr-preview/pr-507/src/editor/editSettleSignal.js\":\"79cdd6876b48092a\",\"/knowledge-medium/pr-preview/pr-507/src/editor/insertImage.js\":\"e190c58de51bd77d\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceCompletionRange.js\":\"3bf6b416530b71f1\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceTargetTypes.js\":\"12d1e4adab20e3b6\",\"/knowledge-medium/pr-preview/pr-507/src/editor/syntaxContext.js\":\"ed3ce1c533fed123\",\"/knowledge-medium/pr-preview/pr-507/src/editor/triggerMatch.js\":\"4a692a56947c1c30\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/AppRuntimeProvider.js\":\"a4ffd561036c6993\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/BlockFocusShellDecorator.js\":\"45b01894e4ad347e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/ExtensionRenderBoundary.js\":\"9250a77edd3970d5\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/PanelContentRecovery.js\":\"734df37819f5ca09\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/apiCatalog.js\":\"7abae36999633657\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/appRuntimeController.js\":\"530bea30c214adce\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/approveExtensionHere.js\":\"cec74776da1a30d4\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/armedCutAppMount.js\":\"354a1d1b9cad696d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/batchableKeyedStore.js\":\"552f62769f3bb0d1\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockInteraction.js\":\"9cde9038d0121d8f\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockSelectionAction.js\":\"63e438d9ca05d132\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/buildApprovalRecord.js\":\"118e1011206132c5\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compileExtensionModule.js\":\"5bb658ab860b0b19\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compiledModuleCache.js\":\"75d967cd78a71043\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/confirmExtensionApproval.js\":\"620a525a0ed384db\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/continuousGestures.js\":\"79738c2b30d6c170\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/core.js\":\"dbeb757ad8c62193\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/defaultRenderers.js\":\"05a595bef93396a4\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/definitionFanoutAppMount.js\":\"5d0ca73f0162523b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dialogAppMount.js\":\"db718a0ee8808f02\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensionSeeds.js\":\"06428570cf332772\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensions.js\":\"13bc538722c1b6ca\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/exampleExtensions.js\":\"f4ddfea25999307d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionApprovalStatus.js\":\"5aaa1a99d4d52ea2\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionImportPolicy.js\":\"2651524987a51197\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrorToast.js\":\"47128cf49de93361\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrors.js\":\"e7bedf1d4615bc52\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLookup.js\":\"c23d2d0d0c22049a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionToggles.js\":\"61bc52551f976b51\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionUtilitiesCss.js\":\"6189edcba4063cca\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionsUnderReview.js\":\"a3d63dd58201a4b1\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/kernelPageDeletionGuard.js\":\"fc16ccb42b55b31e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/liveRuntime.js\":\"d423c8bc2361def4\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/normalizeExtensionSource.js\":\"5f83039dabd7c273\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/openExtensionsSettings.js\":\"533bb710fce4febc\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/overridesCache.js\":\"7107f82f7ba21598\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/pluginIds.js\":\"cda32cd6c80d5641\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/processorRejectionToast.js\":\"1dcc55506d447ab8\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeActions.js\":\"2c51af798f60edf3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeContext.js\":\"4f19b1c50de65867\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticAppExtensions.js\":\"efda63b49cb2d683\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticDataExtensions.js\":\"fa31ecbddceaa513\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/toastAppMount.js\":\"d0e87aa2f419f6a3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/transpileExtension.js\":\"294a387cfab9b35e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useOverrides.js\":\"39456ff0452d2a81\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useShortcutSurfaceActivations.js\":\"7d7ce817aae15404\",\"/knowledge-medium/pr-preview/pr-507/src/facets/discoverToggleTree.js\":\"d84c7feb29800398\",\"/knowledge-medium/pr-preview/pr-507/src/facets/facet.js\":\"6c0e857b72e5e02a\",\"/knowledge-medium/pr-preview/pr-507/src/facets/resolveAppRuntime.js\":\"a49aa3ea139bf973\",\"/knowledge-medium/pr-preview/pr-507/src/facets/runtimeEvents.js\":\"60355b5aea470943\",\"/knowledge-medium/pr-preview/pr-507/src/facets/togglable.js\":\"dcab6eba2002a0c3\",\"/knowledge-medium/pr-preview/pr-507/src/facets/variantFacet.js\":\"e679f51a3cf1c78d\",\"/knowledge-medium/pr-preview/pr-507/src/facets/verbFacet.js\":\"c6f0161db17b4135\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/block.js\":\"2c62775505ea3ed8\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/focusedChild.js\":\"a4243f216a79e065\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/propertySchemas.js\":\"942a4af82466c760\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/typeRegistry.js\":\"3e210fe738befcb4\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAncestorCrumbs.js\":\"8a05b496028504da\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAutocompleteListbox.js\":\"1cb6d02d4342d368\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedSearch.js\":\"236d63a9b9fdf576\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedValue.js\":\"b3e8f322cc80d674\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useFacetValue.js\":\"1aa6df7fd8a57e02\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsFocalRender.js\":\"dc2e72b9e5ed2cb7\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsReadOnly.js\":\"635a250bff623e26\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMaterializeBacklog.js\":\"5ec3b9127e3b3050\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMinuteClock.js\":\"b721e935aca508b1\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePanelLayoutProjection.js\":\"d1bc5602968de784\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePendingInvitations.js\":\"a467714c4ca28263\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRendererRegistry.js\":\"90d4c1fdb5f15384\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRetainedFieldRows.js\":\"35c8f4c1dcde5ef2\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useWorkspaces.js\":\"7ac2976c8d43109e\",\"/knowledge-medium/pr-preview/pr-507/src/lib/utils.js\":\"43fea2ec9561d6c7\",\"/knowledge-medium/pr-preview/pr-507/src/main.js\":\"91a43c5b4229286f\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/MarkdownImage.js\":\"fe6292e5c241f434\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/blockSeparators.js\":\"6fb38be03a39bd0b\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/context.js\":\"6cb1c690cc4a688d\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/defaultMarkdownExtension.js\":\"a6004a7dafa5f8bd\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/extensions.js\":\"c9ac2fb03941b219\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/renderMarkdownHtml.js\":\"1b7beaa23154a7c9\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceLines.js\":\"2d49b28e46a8bdb9\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceSpan.js\":\"83e9b7d916a15742\",\"/knowledge-medium/pr-preview/pr-507/src/minimal-editor.js\":\"c7d22cdb0216084e\",\"/knowledge-medium/pr-preview/pr-507/src/paste/armedCut.js\":\"ed0deec4042c34e8\",\"/knowledge-medium/pr-preview/pr-507/src/paste/captureMediaVerb.js\":\"51f6c8c65394f557\",\"/knowledge-medium/pr-preview/pr-507/src/paste/clipboard.js\":\"3becbd790c26e5ed\",\"/knowledge-medium/pr-preview/pr-507/src/paste/decision.js\":\"43ff02280b7b256a\",\"/knowledge-medium/pr-preview/pr-507/src/paste/operations.js\":\"33b1898af4e77569\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/AccountHeaderItem.js\":\"b3a4d7f1b61e38ed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/index.js\":\"2c6879bbcec929e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"fe4bf142f1d53881\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askAgent.js\":\"a65c6115ed1fcc09\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askedStore.js\":\"02cc1d3379b09878\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f23f515c075b8bf5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/chipState.js\":\"d6f18ed3b65641c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/dataExtension.js\":\"8638e0ebac3e23cb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/index.js\":\"09c28da429675595\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0e30d04b1517736c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/retryAgent.js\":\"609443482f322b59\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/schema.js\":\"3bc8868eac5b1769\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cb644137c4232171\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/BridgePairingDialog.js\":\"57301b3bf01adb2b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/addMedia.js\":\"66ac4adca4cf87d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/backlinks.js\":\"31d7ad51140328ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/block.js\":\"682ba3a0cfb7e882\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/context.js\":\"40d1e70a644c249a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/displayIds.js\":\"f5e30c10182200ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/index.js\":\"059cc0265b7ace56\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/outline.js\":\"5593231e7dd185a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/properties.js\":\"beaf4a75afcb0c6a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/refs.js\":\"846c077c4d53fa50\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"70d78184d2729569\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/search.js\":\"d9eb6bcf7ee0eec8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/shared.js\":\"327f011164345173\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ebe612611117661f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/text.js\":\"bf2a9db58c4bac56\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentWrites.js\":\"edce1ffaba9cc5a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/authoringCatalog.js\":\"c729ce8aa2b1e515\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/blockRefTargets.js\":\"a8264747a44f188f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridge.js\":\"f7f850edd386cf61\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridgeLoop.js\":\"cf3a8fe6f03b988f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/changeHistory.js\":\"854c55a194e9ff78\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commands.js\":\"59c383a93de9266a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commentsCommands.js\":\"91c4f2cdb1294d59\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataExtension.js\":\"f8afc1b0892480f2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataModelGuide.js\":\"e3d3cbf7d124a412\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dayPropertyInputs.js\":\"42442ae0758c73d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/describeRuntime.js\":\"9771af81c25ed2cc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/extensionLint.js\":\"c7b1de32946c9a62\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/grainAudit.js\":\"2a3ae98af1b6b3ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/healthCommand.js\":\"c686e2d2e04687a4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/index.js\":\"2fa4a2e48189e777\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/presetIdentity.js\":\"37037643547581e8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"3df8ef7fec57f94d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/readMedia.js\":\"aab03d270acea01b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/schema.js\":\"711ce3e803d015d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/serialization.js\":\"97a06b1239d4e3fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/targets.js\":\"aaf43d3268077583\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/tokens.js\":\"e4b4e6c8f18b6468\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/watchEvents.js\":\"198bfeb04db97468\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/workspaceGuard.js\":\"80acb8ad37d6837d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/writeCommands.js\":\"ad5f298c5a06c939\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/AliasCollisionToast.js\":\"4992a5b2c643bc31\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/DuplicateNameBanner.js\":\"325df72f85c1337e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/collisionMerge.js\":\"463c5e622489b411\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/dataExtension.js\":\"81b450ea3c1e713e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/index.js\":\"66e1e86900ad55c0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/mergeCollisionAction.js\":\"ad38e652012e7fcc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/pageStyling.js\":\"e19c3ad8c46aaa75\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/rejectionToast.js\":\"4c2c1035195e4601\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/syncProcessor.js\":\"c3c7cd5741b9a7fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/actions.js\":\"85e8cbfea1d9f3e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/addComment.js\":\"a2fecdb76fb4c1c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchor.js\":\"4c8c84e21137f81a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchorState.js\":\"c789c9e5e440845b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentCard.js\":\"a4bc2244a855f0da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentLinks.js\":\"5c569fbc3ae31908\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentMoveActions.js\":\"ee8d15c713ec6c8e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentTargetPicker.js\":\"598075deed3043da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/confirmThreadDeletion.js\":\"29eeb0745674e878\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/container.js\":\"1051c51b840d37b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/dataExtension.js\":\"a5c73e82507ce4be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/deleteComment.js\":\"18b446a2f2cc797d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/highlights.js\":\"7d501a21cb54b9f1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/index.js\":\"9d27bfc5d7f03348\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/linkedCommentsPill.js\":\"f1b5d13134f04b3a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/margin.js\":\"02e97a8627acfe00\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginAnchorLinks.js\":\"d8636bee66637fe0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginSchema.js\":\"fec63d7ab9f2ccec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/newComment.js\":\"67c234c2186d5b38\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/placement.js\":\"a971c2a35d81b99f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/queries.js\":\"511305cd496aed95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotePosition.js\":\"5553d82ba816bf56\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedIn.js\":\"fe06a3ea3e6fea52\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedRange.js\":\"289632e12b4d0009\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/rangeRefs.js\":\"8e7804ce70e55f83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readHighlights.js\":\"295aaf8cbb092eaa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelection.js\":\"545ad534377a0ef7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelectionUi.js\":\"9ea62998666a7532\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/reanchor.js\":\"0701ad39644acf07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/schema.js\":\"57855e14c85b14a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scope.js\":\"fab9ee2319da77ea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scopeThreads.js\":\"45f4b6f869c07cdb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/splitRetarget.js\":\"03ea5eb71c66f2ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestionCard.js\":\"0834a6afbf00fd0f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestions.js\":\"70f6b85e9830e240\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaries.js\":\"98b6e5e79942e6de\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaryBatch.js\":\"0ee8d02093af8a96\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/surface.js\":\"7e89865ee2660ff8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threadNavigation.js\":\"d7c03ca779c8b1a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threads.js\":\"2182fd8e9488235c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/ui.js\":\"ca3547636dba8eed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/uiStore.js\":\"7af13efe018374b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/appIntents.js\":\"be056e678475c349\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/confirmSharedContent.js\":\"0584cd14cd323bee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/index.js\":\"13b4d6e16150ad9e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/index.js\":\"4b84b346429b8ec7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/status.js\":\"562b01a17e19d654\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"3492365f62121f0f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaBlockRenderer.js\":\"aaec1f8307f3bb95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f7f8b92181557614\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaUploadReconciler.js\":\"76731cc7ad40a28e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetDownLane.js\":\"4be13e062d8fbde5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetResolver.js\":\"12cff53a87ee5d86\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetUpload.js\":\"e79ea7053e3ec770\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/attachmentCleanerIO.js\":\"ea4f795fd3461ad1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/supabaseAuditIO.js\":\"5b588660c3986c40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/blobStore.js\":\"084304ebff523007\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/browserMedia.js\":\"a1b5bc0ecbb59152\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/byteStore.js\":\"ab484c38e84b2220\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanerIO.js\":\"101c3576769fd74a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanupAttachments.js\":\"cd8d10cd17871008\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/dataExtension.js\":\"517b79d3e094a96f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/downLane.js\":\"0c6bfe92f439ae88\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/index.js\":\"1307a429a1f37693\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/insertImageContribution.js\":\"f04ae20dd2228b22\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneArming.js\":\"2a5e1ca8135b94c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneLock.js\":\"642a27e263e35001\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaBlock.js\":\"b5cb01abfc9f1f6c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaCapture.js\":\"fd68ce76f2d7ab0c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaLanes.js\":\"49ef85893b9a4efd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewers.js\":\"37c8b726d01c094e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewersFacet.js\":\"7caf5f7b877a46d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/pasteCapture.js\":\"ece9e1860315766b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/resolver.js\":\"11bcbf12b5981d0f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/retryUploadsAction.js\":\"c94566ad639a307b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/storagePaths.js\":\"baf9553a126d6156\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadDrain.js\":\"6afc4097374d36ff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadLaneStatus.js\":\"b33df7e5b1546ebc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadReconcile.js\":\"25e5086c645376ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadRecovery.js\":\"9b97536739809966\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadStore.js\":\"98a862a4c7d059b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/useAssetObjectUrl.js\":\"f3d39dc0ca79e266\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"9e24fbf994377aa7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2028af6265d3bc68\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/facet.js\":\"7d961d3ce71b9ed7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/index.js\":\"31d35d9dbede1da5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/prop.js\":\"9942d29184fc05dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinkFilters.js\":\"454b3b35b4f33665\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"99b717dbd0ca4705\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BlockEntry.js\":\"065c40e801fe48da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/LinkedReferences.js\":\"1c2513f43c27d914\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"7b165486afcecf22\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dailyNoteDefaults.js\":\"7bd8bcfb244d5a2c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dataExtension.js\":\"a250dfd8b42fc3cc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/edgeExclusions.js\":\"f86477f411245734\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/filterProperty.js\":\"d7e7b2ee9cd604b7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/index.js\":\"ceb10379aa6a4bb0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"9fb2bdb5017622d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/applies.js\":\"548af9670dfb8481\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/countQuery.js\":\"5c8178b6e5a74191\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/expansionStore.js\":\"d93533829e367354\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/index.js\":\"17b15397c395930c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"b139e65abc707d3f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/presentationInvalidation.js\":\"0139cc9b608d3a36\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyEditorOverride.js\":\"4448c347297aeba5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyFilter.js\":\"be22646397a6f559\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/query.js\":\"c1a79822806527d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/resolveFilter.js\":\"704977ac548d3147\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sourceBatch.js\":\"543c9404048f3062\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sources.js\":\"24fde88dfa8d1b8e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useBacklinks.js\":\"c01784c4ec5cb1e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"02d34160d2e63eaf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayCelebration.js\":\"b449ddb72dd96fc9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayOverlay.js\":\"680869695c353f52\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/gate.js\":\"8bf55b9bddba885d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/index.js\":\"6a3e359089f71a6f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/wolfTheme.js\":\"7c518777da4a44b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/BlockDragLayer.js\":\"115ecb29f02e43ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dragController.js\":\"42aba03a22cc3be7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dropTarget.js\":\"f85f08c9c4b517ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/index.js\":\"2ca13df9365b561f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/projection.js\":\"1aa94cf5a3db0db3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/BlockMetaCard.js\":\"17d61bae286a5943\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/index.js\":\"45057d912bfb7ad8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/AddTagDialog.js\":\"5721c5c46cb79d05\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"57061c48a1975d0c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/TagNameIssueHint.js\":\"7c2cc7ffeb3d074e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/addTagAction.js\":\"131a1dacea03f74b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/appendTag.js\":\"a897481974ea0656\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/config.js\":\"3a2342c32c2120dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/dataExtension.js\":\"6fa54632e8738449\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/index.js\":\"1116d25657bf4084\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/propertyEditorOverride.js\":\"fa255442ef83c9b7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbList.js\":\"53c4092c1dbcdb71\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"6d1a086376d71aff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/Breadcrumbs.js\":\"6b2826f69a9484ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"3f49b11da0157e1f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6e5d7708190e0e0e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/index.js\":\"760fcdf9a39949db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"9fc322214cae9816\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/CharacterCountItem.js\":\"2c258fc1a7e074c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/ProfilePropertyEditor.js\":\"cfa11994690fc0b7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/actions.js\":\"ec318b982f60d78f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/blockType.js\":\"a54ec3b95be37104\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/charCount.js\":\"51d3f12ad07f199b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/dataExtension.js\":\"7a69e00a4fe15bde\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/index.js\":\"c15889cdf179faa6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/profiles.js\":\"1bb4a400b9003205\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/properties.js\":\"a85b86cf1a7fba4b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/subtree.js\":\"7f49d28b92ac05d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/textCounts.js\":\"5ff86b8c9b651ee2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/colemak-keybindings/index.js\":\"9d46eeda3b9d4b25\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/CommandPalette.js\":\"8b978be91f638c2a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/HeaderItem.js\":\"ed846be8349e6a14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/context.js\":\"6a6778b531014b57\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/index.js\":\"1c15becd79661c87\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/selection.js\":\"2b487093cf1536df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/toggleStore.js\":\"990dd13480084906\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/useCommandPaletteActions.js\":\"73fe7e52beb2c256\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ContributorBadges.js\":\"7752261a2d2fb6bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ProfilePicture.js\":\"2d685d0279bf58fd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/author.js\":\"87a5cd16b30d0bc9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/codeMirrorExtensions.js\":\"c1a2662ed67ae1e5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/dataExtension.js\":\"088fd94c3556e4b1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/index.js\":\"692a7ff80cc7c751\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/mentionAutocomplete.js\":\"a68231f2d53e8d1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/processor.js\":\"2bccc8c959b4bf08\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/profiles.js\":\"4f6d1bfd41cf322c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/queries.js\":\"1f67a934a6398e5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/schema.js\":\"41fdb72d1cac24e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/useCommentAuthor.js\":\"05976d3779a54cb0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"6ca4fbb75a0743b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/followOrigin.js\":\"15d897ec5ed90aad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/index.js\":\"61a0feb587771bf1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1841c669906edada\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"06f0ec471f9b5fc2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/CalendarGrid.js\":\"c1473f0d61b43b5a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DailyNotePicker.js\":\"58d0884bbc8ebeb4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"34343a5657ba32b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateNavDecorator.js\":\"ebc8dd62e9588a87\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateScrubOverlay.js\":\"991b039c2a67ac6c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayPropertyControl.js\":\"5e8458cd8d97b250\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayValueReferenceControl.js\":\"e44434029bcbdc55\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/HeaderItem.js\":\"dfb7a40b7fde78bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/ReschedulePicker.js\":\"8eafc50478df9478\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/SpreadDatesDialog.js\":\"74650a1373cfb48c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/actions.js\":\"e33d90ced672547c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/blockDateAdapter.js\":\"fe31f0b4fb44d21b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/calendar.js\":\"50f4386112337890\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dailyNotes.js\":\"97b7eb7a8490917b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dataExtension.js\":\"071cd01dc204f097\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubActions.js\":\"44e91b17095cb713\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGesture.js\":\"f8b6b6737918fc6a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGestureActions.js\":\"e894b8df4fb6b6e8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubRecognizer.js\":\"858d587965f55937\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayProperty.js\":\"400fbad88a082ebd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"eadd265a236947bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/deletionGuard.js\":\"e50d86d2456761b3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dueQuery.js\":\"ba998e790be5ad48\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/index.js\":\"9e7bf01340624b8c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/landing.js\":\"d0cb07baf9d3f09d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/localSchema.js\":\"8dc7ad1f4489ef4c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/referenceDateAdapter.js\":\"1aed95126700a12e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/rescheduleAction.js\":\"cce0ddd24d114c95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/schema.js\":\"551f1d20fb0f74da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadBlockDates.js\":\"680b47723d3dae4d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadDatesAction.js\":\"4894a78859297311\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/today.js\":\"2a7c4dd503a38d83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"65f138dd3b24a342\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"6cc7619bcb144a5b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/audit.js\":\"584f80e7701ab61a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditAction.js\":\"17e72c02eb23a610\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditRanges.js\":\"0d967e691bfbcc47\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/diagnosticsSource.js\":\"7216638d9ef73203\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/divergenceScan.js\":\"cdaeae6fd697f40c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/index.js\":\"67779287bd83d7b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/propertyChildrenChecks.js\":\"4e46b2b8f896dafa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/referencesMirror.js\":\"d088ecc98f70d1e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/rowJson.js\":\"c5c693bb11d8d041\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/schedule.js\":\"34fc018000f1c446\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/store.js\":\"f2075ebfe8b89da3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/action.js\":\"e4754228987d0e73\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/index.js\":\"7f85d8e889931c00\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/plugin.js\":\"528215692363a564\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"a0f16f34487278d4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/actions.js\":\"5b4c9bd7d035de80\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/changeMarker.js\":\"7b61fe9252307a47\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/diagnostics.js\":\"1ea2a523dc8e69da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/fileSystemAccess.js\":\"1c3686c04602f933\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/filenames.js\":\"5af0d3fb70b5c583\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/index.js\":\"cc8ceb518198534f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/mirror.js\":\"e0a8652c9c573fa7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runLock.js\":\"3ac1ff04914169d2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runtimeHealth.js\":\"3fe7b6aaf7471766\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/schedule.js\":\"0a110652570cf205\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/store.js\":\"ea41bb510ac8653d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/index.js\":\"e9228fa89f4a2b6a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/themes.js\":\"667d861dd0d104df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/facet.js\":\"4ca1c8828320afa2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/useDiagnostics.js\":\"2a28a947953f8b9e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/dismissals.js\":\"9dbe7feb4a68366f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/index.js\":\"6d31991f39a937f4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/status.js\":\"425f323a0749709e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/store.js\":\"eaa53afaf36ce58f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"44b449dfb441a5e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsSettings.js\":\"411397e9dfd54f8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/actions.js\":\"cdb9db5268f77205\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/config.js\":\"58e04ea79ab5f71f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/dataExtension.js\":\"2aa65951f5d19c15\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/effect.js\":\"4fd17b718a8a45ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/index.js\":\"1fff854b7ebc72c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/propertyEditorOverride.js\":\"15920623416f436e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/useToggleTree.js\":\"5b2d2acb4c51061b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/ExtractTypeDialog.js\":\"657a57e3f5ce8a0e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c274c842f95b2649\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/PropertyShapePicker.js\":\"b6765d9d47641ff4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/action.js\":\"bda75fd4417a857c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/index.js\":\"1998a71ed45ce417\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/FindReplaceDialog.js\":\"7c5ef82a80cd275d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/HeaderItem.js\":\"b94541db2f748f01\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/dataExtension.js\":\"5eea30c0c94ae911\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/index.js\":\"bd05fe6d309d085d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/search.js\":\"d9f4e188a563516f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/toggleStore.js\":\"ca3e40b7b64f0521\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/LocationPropertyEditor.js\":\"f9a6c5c3058e719f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/MapView.js\":\"4eeb373faaf588ad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/blockTypes.js\":\"c0670b67ce705e84\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/codeMirrorExtensions.js\":\"876048dd3d75cc08\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/createOrFindPlace.js\":\"d65e76e593a2be97\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/currentLocation.js\":\"bfa2fefeffa33af0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/dataExtension.js\":\"971359887260ddb4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/geoContentDecorator.js\":\"f2229f82418360bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/googlePlacesClient.js\":\"0f31b5ecd0448639\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/index.js\":\"268992897b2bfea1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/locationsPage.js\":\"bc698643df7e7cf6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/mapViewport.js\":\"61698e7757b75fab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/pickCurrentLocation.js\":\"70f87be3c5a27059\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeAutocomplete.js\":\"d5040f08b1bc5125\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeNameCollision.js\":\"ff22afb0f3409d5b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/properties.js\":\"31835a189d29b4d2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/propertyEditorOverrides.js\":\"76d3daf92f22441e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/query.js\":\"13293b96f4cc5e5d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/usePlaceSearch.js\":\"c1337763eb327d02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"bd23598817a7087d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"4a15095cbc145fb1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"6aae550e9cdf4ada\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/config.js\":\"bf9ebe5ba5655ee8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/dataExtension.js\":\"d741d97a143ee091\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/facet.js\":\"626e1e42f2d48406\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/grouping.js\":\"49cec521cc10562d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/index.js\":\"f2bdec2e425c1a21\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a3fee6380601ffe5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/query.js\":\"b4a9b97f534073fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/resolveConfig.js\":\"b8df7cc93dda07b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3b0c3600076e0b91\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"cd4baf9890afa47d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlDocumentContent.js\":\"eb78e67335b4b5d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlFrame.js\":\"24c89f6c3cb324ad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/actions.js\":\"57b98fadf6fe883a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/blockType.js\":\"7899e00849ca8def\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/confirmRunScripts.js\":\"7049b46ff0533213\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/dataExtension.js\":\"9922db90aad3158e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameAnnotations.js\":\"9737751bbbaa626e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameDocument.js\":\"5f24becefab3ccb7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameTheme.js\":\"5c7351586324919e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/index.js\":\"ff15116482f16033\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/scriptConsent.js\":\"cc6665c77bfe1fa4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/sourceMap.js\":\"fb04144b96d4fccd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/useDocumentScripts.js\":\"e36ca588598a38d4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/index.js\":\"ca6d9514d431b4d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/record.js\":\"d9f4fa323ba9de4f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/recordStore.js\":\"8a1970aa8df51546\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/responsiveness.js\":\"3d1571c24062bb40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/schedule.js\":\"650869ad07900043\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/sessionContext.js\":\"f48dd555a168617d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"3b1c54546c46b900\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"3f80773f84e4db8a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/actions.js\":\"7b69ab508fb4646b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/config.js\":\"701d0baede03a6e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/dataExtension.js\":\"15066175065ed991\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/effect.js\":\"f4c229b8b70b2dd9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/index.js\":\"4eb3e5e0f71d50f4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/keyCapture.js\":\"f1c7d0dae3788337\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/overrideStore.js\":\"12fcd1b6fc51f922\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"242da6ea9ec84c23\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/HeaderItem.js\":\"57d6eb40f451391e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/LeftSidebar.js\":\"b6dea1b2cce08914\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/actions.js\":\"45ebc383340705a2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/facet.js\":\"01d147bf1ffe925d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/index.js\":\"a082771baebd4899\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/shortcuts.js\":\"695420c6ccf34161\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/toggleStore.js\":\"9d51b156e408f810\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/MergePicker.js\":\"dfa32ae94fbb8a21\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/index.js\":\"4a379a897a564b48\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/mergeAction.js\":\"d143e684e7e8f897\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/strategy.js\":\"4221ae2ba4840fc9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/Button.js\":\"642d93a3e20f5b73\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"153e13a7c26dc4c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/defaultItems.js\":\"880f2d5e37b68236\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/facet.js\":\"7ce56e61e8436d0c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/index.js\":\"0ab543e5a19311a7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"3abd41a05fb16fbd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/actions.js\":\"6fe0411c6b233f54\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"b928f5e250fd4115\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/facet.js\":\"f12b73c177a55f64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/index.js\":\"c64822ff5afc39a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e03e1a5fec0a42ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f118d72c986e5d64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/contextMenuItem.js\":\"56dfbea09428f94e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/index.js\":\"ad19ac62340a9019\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveAction.js\":\"539a81c21e7fda6b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveBlocks.js\":\"0275ab885eb8b33a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/selectionAfterMove.js\":\"f9f56ed55edb301d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/TutorialBanner.js\":\"e8a4e8ae0c739ae1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/action.js\":\"a09ecd9fd55f7b37\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/bannerDismissal.js\":\"1b3472adeae9e7ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/documents/cheatSheet.js\":\"4ec747e5bc1f822c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/index.js\":\"8e8568c0b1ae2a99\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/keys.js\":\"c8c1ef27798331aa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/landing.js\":\"9cc3e932c86ebb0e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/outline.js\":\"8b8fb49a71d9ca86\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/seed.js\":\"652be70799ec9373\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/PerfTrendDialog.js\":\"f8d8c9d3c43bfad4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/analyze.js\":\"eb94b861b1079a04\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/diagnosticsSource.js\":\"0027f0fd7275af07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/index.js\":\"2e89883bb177df02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/load.js\":\"ce80e722df2bf776\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/monitorRun.js\":\"0f3baf920fe1a1fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/schedule.js\":\"2f43575f0bf30e80\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/series.js\":\"9429a335eef85317\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/store.js\":\"4ac198fdafba830c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/trendAction.js\":\"e669196932728b2a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/verdict.js\":\"5238c61e6a9156b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/clickToEditAction.js\":\"545f0ea4331e5ee3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/index.js\":\"f19ddde8cab8bf69\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/interactions.js\":\"8057a48cc90a372b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c9d138b9448b9366\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGate.js\":\"065b87f352c206af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGateDialog.js\":\"9071a5816a336ad2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/action.js\":\"058fe3cf895e171c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/index.js\":\"6cc71083929c3191\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/localRunMessage.js\":\"bdd1f7efeae14ea6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/plugin.js\":\"d434c730b018e074\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/progressReport.js\":\"8b5f64ed459c560e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/sweepProgress.js\":\"0fecfaf0c1e6bd4f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/FieldRowRenderer.js\":\"6f0abbfb10302133\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/ValueRowRenderer.js\":\"3e29ac96f0b35d2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/actions.js\":\"63df8abaab7c91ac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/autocomplete.js\":\"8083666d0bfb5be2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/fieldRow.js\":\"899ba3efd83daf91\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/index.js\":\"2c5b8a4e36f1beba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/referenceWarning.js\":\"0a1d848ddf107936\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueAutocomplete.js\":\"dfb37da804bf4569\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueSchema.js\":\"d2dacd195ead5bf1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/HeaderItem.js\":\"e024d36c78a2b674\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/QuickFind.js\":\"0108b500f615151f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/index.js\":\"9b8ff53185811d65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/recents.js\":\"47b50f4316f6d186\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/resultItems.js\":\"e47cdcf318246e94\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/selection.js\":\"06ddc4a6901862c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/toggleStore.js\":\"a63368631d8902fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/HeaderItem.js\":\"fa1214873a9f88c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/RecentsPageBlockRenderer.js\":\"103cb6b06b8ffcff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/grouping.js\":\"18069335fdcc455d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/index.js\":\"cc3e9ae480f567be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/target.js\":\"cf25e3f96f3c13f5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/codeMirrorExtensions.js\":\"628cd2d8a110e773\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/contentPrefill.js\":\"e86e9292563a8184\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/dataExtension.js\":\"ab606e1d21fffdf2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/index.js\":\"656db373c80eca33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"1bf3869f3ff7c78c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/invalidation.js\":\"3753191bd171c52a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/localSchema.js\":\"0e067ec868472039\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/index.js\":\"9d4bdc387f6c6958\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"205d20ea49a31874\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/index.js\":\"131e00cf8e23c5ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/referenceNode.js\":\"956b9dfc0ea8c3e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/remark-reference-occurrences.js\":\"524d9156b5dfc520\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"ac9c0e2bd5a104c6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/index.js\":\"16cc94378c916dd3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"76028acc76579256\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"0a15c259f58c8005\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/mergeRetargetProcessor.js\":\"760640911e862c12\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/parseFence.js\":\"d1444e0da823ab8e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceParser.js\":\"bcb7c95f16d640ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceProjection.js\":\"74bd895f1b250dff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referencesProcessor.js\":\"9ce40d57cfb5afce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/renameProcessor.js\":\"4d0fcc83a7c0d834\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/spanReplacement.js\":\"d45894e0781cc69c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/htmlToOutline.js\":\"03a9e693a431265d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/index.js\":\"e805e8f6f847434c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/normalizeClipboardDom.js\":\"f1121569a216ee77\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/pasteDecision.js\":\"18a7108e169a8578\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/action.js\":\"0ef203b3d9f9628c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/blockIds.js\":\"9820a67548241e9a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/content.js\":\"b6f52801bee0530e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/effect.js\":\"ac4450cbc0a06d1c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/ids.js\":\"2e0347b2fd86e48b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/import.js\":\"b32c744189e7434f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/index.js\":\"a039fb84d7a80bd6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plan.js\":\"d826636879170522\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plugin.js\":\"895c51aed89ad1d2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/promotion.js\":\"ad9940af26497045\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/properties.js\":\"b6a00ecb3117471a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/references.js\":\"cc357e0fbf6fec85\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/report.js\":\"6a309ca895e063ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/roamMemo.js\":\"f2871de032e8d2bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/runtime.js\":\"d4085a046d8d9487\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/schemaReconciliation.js\":\"575b1a2a17810a24\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/srsMarkers.js\":\"395e0c3440b2c7ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/todo.js\":\"f27ef44442d08f92\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/typeCandidates.js\":\"5a857988a2420cb8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/types.js\":\"0b25f18bfe81b56e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/index.js\":\"9d91b1f96cb06214\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/store.js\":\"400706cd559bd380\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/HeaderItem.js\":\"df4901cdb33ba24a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"8f21732e713f3e74\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/index.js\":\"d07a4ac7d03b388f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/model.js\":\"3238fe1e898c9ced\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/toggleStore.js\":\"533d5f7f14c2ae2e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/useKeyInspector.js\":\"0a9d01ff3df0d0b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"6754218fd78e7637\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/ShellDecorator.js\":\"770619e148f28e02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/actions.js\":\"f95b9b90dc322be6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/exclusionsFacet.js\":\"d9684f465512240c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/index.js\":\"8613cc5aa16c07df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/shell.js\":\"b8f43283cd3928c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/surface.js\":\"c9e0ebc8a00e00df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/walker.js\":\"0c2bd66837580fd7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/RescheduleToast.js\":\"1485ebce0f370dbf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/dataExtension.js\":\"6083b4634e39fd59\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/index.js\":\"71f26532eba35ae8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/indicator.js\":\"6c3c7acfdee3b776\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/moveSrsState.js\":\"9d8926f5b937ddc2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"402c6ccef3f53c42\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/scheduler.js\":\"98a36d41e8712a4a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/schema.js\":\"ac1f49b74997b48b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"4447a504f93c2c54\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsClipboard.js\":\"dbb828c02bf31fc1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2bce2495a10b4700\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DailyNoteReviewHint.js\":\"ff5d24773de55965\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DeckPicker.js\":\"f7ccdc6243c72a38\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewControls.js\":\"8b32d30d362dff91\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewDeckRenderer.js\":\"010d74bc0a83b6dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewSession.js\":\"6e21d04258aa54bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/actions.js\":\"88bb13e1105cb1ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/archive.js\":\"3f193c517edbcc5f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dataExtension.js\":\"67a7cf50fb7ef518\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/deck.js\":\"3d557bf57a1215b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dueQuery.js\":\"5f07ff5fe0430bb3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/gradeDecision.js\":\"ac852d654389786d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/index.js\":\"31b3eb0898ec51f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/keyHints.js\":\"34e0d39e39d9a825\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewCardLayout.js\":\"6e5714de9780b1dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewProgress.js\":\"d8c53ac83463844a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/schema.js\":\"9eb29ac0eb4ed100\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/useDueCards.js\":\"66daf364c524be1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/index.js\":\"92d6f0ed16f7d9da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/record.js\":\"8b7f87d1c8c4003f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/index.js\":\"e47860b56f2390f0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/persistenceStatus.js\":\"61eed13ef9ecd205\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/requestAction.js\":\"0dae6f33b12be1a7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/TypeChipsDecorator.js\":\"85af8ed1d69275bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/codeMirrorExtensions.js\":\"70e1b4d643c325a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/index.js\":\"d01227252bc879bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/typeAutocomplete.js\":\"f83073eb93c7a6c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"3e92eb9bf4476378\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/actions.js\":\"d39f95ecae62f38b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/anchor.js\":\"55e1e4f6eb79aa13\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/events.js\":\"9e6d4182b13deb1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/gestureActions.js\":\"1366cd9608d3cd73\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/index.js\":\"7df1d0d32f0a1acb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"034c9719ed8dd226\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/collect.js\":\"9e9b8e29a0b0b642\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/index.js\":\"f6ec3aba897a3abf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/record.js\":\"d7dedae076320f74\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/RejectionDialog.js\":\"547d84796de32708\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/SystemStatusHeaderItem.js\":\"5fe344aba1ef3dc8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/index.js\":\"b53cea030efcac9f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/model.js\":\"eedc5a1e8f4a0321\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/queueCounts.js\":\"6bac87c57f8c5bb2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rejectedHelpers.js\":\"f55fe029bd048e77\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rematerializeAction.js\":\"e751b21ad4a76907\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/useHysteresis.js\":\"896870e56c170549\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/ColumnHeaders.js\":\"df0cc9fad0eef165\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/QueryUi.js\":\"ba750b828c2dad0d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/TableLayout.js\":\"9e9b9cf44c7ceb6c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/actions.js\":\"b3984313438ddb1b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/cellEdits.js\":\"590412e7db517e53\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/childrenViews.js\":\"7f5cf54d38e6be06\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/columns.js\":\"3e89ed2aaa703b07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/controller.js\":\"02cf9a8287dbbfee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/convert.js\":\"67f47e1f0d28f150\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/dataExtension.js\":\"dacbabeca069919c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/index.js\":\"814784ad3058b0c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/keys.js\":\"a38d5e1d9eb027e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/model.js\":\"f50f496a20eb8a6d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/QueryText.js\":\"bf2149bed3217db4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/backfill.js\":\"7fa9541a6b33f3b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/completion.js\":\"9197482d8fd2618e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/format.js\":\"c07cb4b8b7780e3e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/parse.js\":\"512db075add7e39b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/queryValue.js\":\"f70e53b1c65467d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/registrations.js\":\"8530709c1fbe05a7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/source.js\":\"b9f33940ead153be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/registry.js\":\"e5409066c8b0c4e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowGutter.js\":\"54f61660c35f087a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowVerbs.js\":\"5a089ca51ee6ab02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/schema.js\":\"4508a6a89cc84074\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/sort.js\":\"62e0012e62c40bd8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/effect.js\":\"1638330a1c1c255e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/index.js\":\"214b0099902530d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/theme.js\":\"4a4e76391074f057\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/actions.js\":\"7282d503d3884ed8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/dataExtension.js\":\"6efced8e42a6e8e5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/index.js\":\"716d1ebec94508aa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/schema.js\":\"fdaa64793c5afe6b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/TouchSelectionLayer.js\":\"1fad51ecccb8ea8e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/actions.js\":\"dd05c6101b7c9f63\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/defaultItems.js\":\"cf9afc0b3d07b52a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/facet.js\":\"8e59deac6d1533a6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/holdRecognizer.js\":\"f0d19f7debfb159b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/index.js\":\"856a16db89eaecca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/UpdateIndicator.js\":\"50efc80ed592b487\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/index.js\":\"5f57ef27ced851eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/loadTimes.js\":\"34f51989a138f490\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoNotesRenderer.js\":\"5ec360b1a1c2f9e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoPlayerRenderer.js\":\"06bc15c5bae83f96\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoTimeStamp.js\":\"2524d0fb6d7b109b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/actions.js\":\"24e2d41a214327f1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/index.js\":\"849445f0188bfa8e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/markdown.js\":\"8fe339aac7482668\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/notes.js\":\"996f53b9c76946b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/registry.js\":\"79cb9d437a458499\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/remark-timestamps.js\":\"c81a1a2e2f27dc38\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/view.js\":\"f83edae5c57dce68\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/LinkHints.js\":\"7ee78af01e31098a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/index.js\":\"929ce2f7a4160276\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/model.js\":\"b4ef450870d04307\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/settings.js\":\"3328f294b19150a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/actions.js\":\"8e772800045a51f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/index.js\":\"bd65a540513a4fb2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/interactions.js\":\"638cb8511a3c9c63\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/workspace-header/index.js\":\"c92e643b54e5566d\",\"/knowledge-medium/pr-preview/pr-507/src/registerServiceWorker.js\":\"b4efaac50217b728\",\"/knowledge-medium/pr-preview/pr-507/src/requestPersistentStorage.js\":\"ea4af7151d8a30d6\",\"/knowledge-medium/pr-preview/pr-507/src/services/authRequestDeadline.js\":\"3771bbb1e088bf79\",\"/knowledge-medium/pr-preview/pr-507/src/services/authStorage.js\":\"747031f4e33aaf63\",\"/knowledge-medium/pr-preview/pr-507/src/services/powersync.js\":\"cf9d1f078bd90912\",\"/knowledge-medium/pr-preview/pr-507/src/services/supabase.js\":\"55c2ca89b175484c\",\"/knowledge-medium/pr-preview/pr-507/src/services/uploadErrorClassifier.js\":\"93b2910c626fc9b0\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/ActiveContexts.js\":\"6c5813f5be037a09\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/HotkeyReconciler.js\":\"a71273aae7c117a7\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/WipeLocalDataDialog.js\":\"6562013c2ec1908f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionDispatch.js\":\"91a89d3e931d9a4c\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionKeyHints.js\":\"649ba9ae32f6d2aa\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionRefItems.js\":\"46044b39a6372f41\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/applyKeybindingOverrides.js\":\"10398f410ac1dea3\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockActions.js\":\"1e0e32a2cf28d5c3\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockMergeGesture.js\":\"fab8038670353905\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/canonicalizeChord.js\":\"edfc60647ddf1059\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultContexts.js\":\"4a4c56dba7f666a6\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultShortcuts.js\":\"0eced6158ba4c605\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/effectiveActions.js\":\"cee90ca43ce9b2a9\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/formatChord.js\":\"61d503b831b01308\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureAction.js\":\"b4b8e5c6ccf1b5ba\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureBinding.js\":\"d11ac7970da2929b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/holdRegistry.js\":\"2f021c4843356704\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingConflicts.js\":\"f5498b5bed473ec5\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingOverrides.js\":\"9d5492e022976a19\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/pointerAction.js\":\"f1b7cd0c7143774e\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/resolve.js\":\"81c4d30e947520ff\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/runAction.js\":\"a600595e971e8029\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/sequenceMatcher.js\":\"2af8b1f4c74dcb92\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/types.js\":\"c6fec3a27e7b8f85\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionContext.js\":\"40abbf19297e5fae\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionDiscovery.js\":\"84c7e5384c0da0e3\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/utils.js\":\"49c5e50b32cbac2f\",\"/knowledge-medium/pr-preview/pr-507/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-507/src/sw/bootStore.js\":\"3ada35b5ba3c7804\",\"/knowledge-medium/pr-preview/pr-507/src/sw/previewDatabases.js\":\"a743a92dd81c75e6\",\"/knowledge-medium/pr-preview/pr-507/src/sync/byteTransform.js\":\"ad2f7b67be5a7c8a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/attachmentCleaner.js\":\"1abebf3a2a3165c4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/attachmentParts.js\":\"ddc03a2d895a7858\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleParts.js\":\"05b66ce456bee4c6\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleRecord.js\":\"90cc7d8ec0e11257\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/manifest.js\":\"881bb9751e07e8cd\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/takeBundle.js\":\"070667a0850ebc47\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/verifyBundle.js\":\"a13e736afeec5b53\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/cleaningStage.js\":\"6c6c94fe02da5cb5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionKey.js\":\"17c2e7d0935f35c1\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionServer.js\":\"b34212db010d60b5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flip.js\":\"ef46ddef7a62a943\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flipAttempts.js\":\"652cc5d045c88ec7\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/pages.js\":\"701ac69acdb9af95\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/preflight.js\":\"6992244ee48bebe8\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/reseal.js\":\"b66a2d11aca17d3b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runConversion.js\":\"03df86800bfa28b0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runLock.js\":\"6386cbae9ed99d71\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealing.js\":\"e1464c966868c53d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealingStage.js\":\"b206b1f48c56e0cc\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/stage.js\":\"31cae50b0e24d90d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/verifyReseal.js\":\"074acdd9370cdf8b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aad.js\":\"da70d83bb09c89e3\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aead.js\":\"296ae026282df96e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base32.js\":\"db17f5724f099bf0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base64url.js\":\"4b92edef0d286de6\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/binaryEnvelope.js\":\"c7419784715b790d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/byteAead.js\":\"d848c0f791e85e05\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/canary.js\":\"cf1717be1cb2e00b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentHash.js\":\"7188aae750b7832a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentKey.js\":\"fdabfbccbcf9531e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/derivedIdNamespace.js\":\"f2b0d8bac5d97119\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/envelope.js\":\"39219b5630ed64cd\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/hex.js\":\"c9c42817642a88df\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/sha256Hex.js\":\"a79a1c4bc8572ad5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/workspaceKey.js\":\"88b6ec35988c8487\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/conversionState.js\":\"f7fa1cb5baa8c95d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/createEncryptedWorkspace.js\":\"5a76834dea6197c9\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/pastedKey.js\":\"9cfdb7e324736717\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"dcfc2335343cd9a3\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/upgradeWorkspacePin.js\":\"238839dfd32fee94\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/keyStore.js\":\"b73c4f40cb1153d0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/mintWorkspaceKey.js\":\"4b51f7d5a892c450\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/modePin.js\":\"c7f844497509a400\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/openWorkspaceKeys.js\":\"0fbbe07a3c6e70f0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolveWorkspaceEntry.js\":\"4d850fc82fe44557\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolver.js\":\"7a01a1c85a01d02e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/workspaceAccess.js\":\"5b904c559035c639\",\"/knowledge-medium/pr-preview/pr-507/src/sync/transform.js\":\"d9f219c053822fc7\",\"/knowledge-medium/pr-preview/pr-507/src/themeBootDefaults.js\":\"6e272bbb3c68942b\",\"/knowledge-medium/pr-preview/pr-507/src/types.js\":\"8e72851780980d11\",\"/knowledge-medium/pr-preview/pr-507/src/utils/ClientLocalSettings.js\":\"c4719e2b2e671be8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/abortableSleep.js\":\"14bdde64fe833899\",\"/knowledge-medium/pr-preview/pr-507/src/utils/array.js\":\"1e63bcc4052027b4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/backlinkAutocomplete.js\":\"2bdd8fa21bd6ee58\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockCrumbs.js\":\"b52bd0cdb2cfe8cd\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockrefAutocomplete.js\":\"4714fa26bd742d79\",\"/knowledge-medium/pr-preview/pr-507/src/utils/cadencedIdleJob.js\":\"2b521cf2d4af7e92\",\"/knowledge-medium/pr-preview/pr-507/src/utils/callbackSet.js\":\"991e04a0859dbeb7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/clientId.js\":\"9fae3be464cac1fb\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirror.js\":\"a4d5855875e8acaa\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirrorCompletion.js\":\"f6d45a1e90fa1a5d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/copy.js\":\"2b1edb72218dbc54\",\"/knowledge-medium/pr-preview/pr-507/src/utils/crc32.js\":\"aa75101a6e0e6184\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dailyPage.js\":\"4407740c34867041\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensics.js\":\"5cfd8d1fb8110657\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensicsHooks.js\":\"0b0a4403f2350d51\",\"/knowledge-medium/pr-preview/pr-507/src/utils/deleteBlockThroughUi.js\":\"f1cdd0cc58806db6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dialogs.js\":\"294688acee9fb976\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dom.js\":\"bb80d35877d747ea\",\"/knowledge-medium/pr-preview/pr-507/src/utils/downloadBlob.js\":\"c342bdf298a74c03\",\"/knowledge-medium/pr-preview/pr-507/src/utils/drawnWalk.js\":\"15f45f853755c752\",\"/knowledge-medium/pr-preview/pr-507/src/utils/exportSqliteDb.js\":\"3f1ea6f0922fbda8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fileSystemAccess.js\":\"83b5b053ff6ef9b3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/flipSlide.js\":\"5d9859192ba8abd1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fnv1a.js\":\"c6d253699e1f6dce\",\"/knowledge-medium/pr-preview/pr-507/src/utils/formatBytes.js\":\"dd113628a0bf8c0a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fuzzyRank.js\":\"e32ff3b56fa5f4ad\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idbKeyedStore.js\":\"8c0cc100e7bc571e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idleCallbackPolyfill.js\":\"0cb6a311f64f0d8a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardAwareScroll.js\":\"b13e827bca152090\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardViewport.js\":\"086e0175fbea0eff\",\"/knowledge-medium/pr-preview/pr-507/src/utils/lastWorkspace.js\":\"8af1782560eb847c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutColumns.js\":\"b34a886c65f90065\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionDom.js\":\"fc247792aaace919\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionId.js\":\"42f1c76f6cdaedb8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkClickGestures.js\":\"a138e573a0e8f12f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkTargetAutocomplete.js\":\"2fba44b65ef1d6b5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbCorruption.js\":\"5fbf329a278007a8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbRecovery.js\":\"934129434aa87e85\",\"/knowledge-medium/pr-preview/pr-507/src/utils/markdownParser.js\":\"fda337d255d6edef\",\"/knowledge-medium/pr-preview/pr-507/src/utils/memoize.js\":\"eb79cede2b8bad95\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameFieldCommit.js\":\"8ffdd5f9421d61b9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameList.js\":\"15fbedc7b8d9f57d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/navigation.js\":\"b5c4f42a5e9a484f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/omnilinerNamespace.js\":\"3236891508532e82\",\"/knowledge-medium/pr-preview/pr-507/src/utils/opfsPageScan.js\":\"c1b0122902bb497d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelClearance.js\":\"81e88f27e1200220\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelHistory.js\":\"ac8fafb9d7c34e7f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLanes.js\":\"16617821f6d9d919\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLayoutProjection.js\":\"9c2012e40534baed\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelScrollAnchor.js\":\"5c9e7d69a8dbd9de\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelUrlFlags.js\":\"9165c9ea2d1c226d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/platform.js\":\"6239a37038d1f040\",\"/knowledge-medium/pr-preview/pr-507/src/utils/pluralize.js\":\"4a991b16fba8b76c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyCreation.js\":\"b1e2e7fe035aca09\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyNavigation.js\":\"24f44b63e3bd14f1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyValueContext.js\":\"ef69e83a6b528844\",\"/knowledge-medium/pr-preview/pr-507/src/utils/react.js\":\"a7cd7957bf9ca73a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeDate.js\":\"9b8fdaf3adabad44\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeTime.js\":\"f19b913242db7eb7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/renderScope.js\":\"53725559db84b903\",\"/knowledge-medium/pr-preview/pr-507/src/utils/resolvedThenable.js\":\"ac9a3c914a1e6ffd\",\"/knowledge-medium/pr-preview/pr-507/src/utils/routing.js\":\"787aa5b4e1b5e24e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/safeMode.js\":\"bc5970d6efffa9a1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/scheduleIdle.js\":\"91ef13a0e052848f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/screenWakeLock.js\":\"6ac2c45a17480c51\",\"/knowledge-medium/pr-preview/pr-507/src/utils/selection.js\":\"e66f61909b5326cf\",\"/knowledge-medium/pr-preview/pr-507/src/utils/softKeyboardGrab.js\":\"3b990a2139defcac\",\"/knowledge-medium/pr-preview/pr-507/src/utils/startupTimeline.js\":\"9ce42117d104d5f8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/state.js\":\"8c10d0ff0050364b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/string.js\":\"840f3dd96a54f184\",\"/knowledge-medium/pr-preview/pr-507/src/utils/surfaceZoom.js\":\"2aa761f471506c1a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-507/src/utils/time.js\":\"5c5e86c98652bd81\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toast.js\":\"ae9274d56344bebd\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toggleStore.js\":\"10e3c73f2f8b11d3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/untilStopped.js\":\"3add53247724da66\",\"/knowledge-medium/pr-preview/pr-507/src/utils/userActivity.js\":\"c3e8ee40032feb10\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewTransition.js\":\"6b6a07c92c1c7fc7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewport.js\":\"ba2b8ba561fdc032\",\"/knowledge-medium/pr-preview/pr-507/src/utils/webLock.js\":\"5e558d1177239fcc\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceRecovery.js\":\"1d27623c12043b7d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceSnapshotStore.js\":\"d6df3877714fc06c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/zipArchive.js\":\"b0017430c03e8eda\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-compiler-runtime.js\":\"8fe7aaf6873ebd4b\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-client.js\":\"0435d683bc319c2b\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server-edge.js\":\"9a37204b118e9776\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server.js\":\"7fedda945ca755e1\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static-edge.js\":\"6c3674ef3090403f\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static.js\":\"3e575a11f8b5641d\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-test-utils.js\":\"86699c0d579ef806\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom.js\":\"4dd60ece03e73f69\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-runtime.js\":\"ec8551d8a527b03b\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react.js\":\"581f3842875ffa40\",\"/knowledge-medium/pr-preview/pr-507/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

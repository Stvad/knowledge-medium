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
		buildId: "cc96c94d20d8-d89bb697",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/\":\"449fdcad72e1ddc7\",\"/knowledge-medium/pr-preview/pr-507/index.html\":\"449fdcad72e1ddc7\",\"/knowledge-medium/pr-preview/pr-507/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-507/assets/FacadeVFS-HlBkoPE1.js\":\"abb1fc60e8d0bf15\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSCoopSyncVFS-BTxNXBoo.js\":\"41a5fdeac495a17f\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSWriteAheadVFS-CiVRkXPy.js\":\"e30249401df66dab\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-3vra9t17.js\":\"740d30edb5d23e9d\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-BF_A8o3p.js\":\"eb53fe0dd39816f5\",\"/knowledge-medium/pr-preview/pr-507/assets/worker-D2wkgaAM.js\":\"e9357fa44c821009\",\"/knowledge-medium/pr-preview/pr-507/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/pr-preview/pr-507/chunks/app-BVw3udyQ.js\":\"cc6a92424821c8fe\",\"/knowledge-medium/pr-preview/pr-507/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/pr-preview/pr-507/index.js\":\"9b78e6f88a86c2dc\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-507/assets/AccessHandlePoolVFS-v-tOVLKz.js\":\"1408a28d40bf4678\",\"/knowledge-medium/pr-preview/pr-507/assets/IDBBatchAtomicVFS-B8J4oErg.js\":\"30e4e14c34f3cb63\",\"/knowledge-medium/pr-preview/pr-507/assets/MemoryVFS-DCZHqwuS.js\":\"03ed463a3841b6e7\",\"/knowledge-medium/pr-preview/pr-507/assets/SimpleOpfsFileSystem-B8BMz0-w.js\":\"e3d14b9ebf53aa14\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-IePrUDTr.js\":\"49289f3ec1984af1\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-Bc57w5F3.js\":\"3270a120332d0595\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/pr-preview/pr-507/chunks/AccessHandlePoolVFS-Bc32IB_D.js\":\"857c1ca277151955\",\"/knowledge-medium/pr-preview/pr-507/chunks/FacadeVFS-D6JH8-JQ.js\":\"a70a8b08479b08fa\",\"/knowledge-medium/pr-preview/pr-507/chunks/IDBBatchAtomicVFS-C9GYWzzx.js\":\"daf555696175e19c\",\"/knowledge-medium/pr-preview/pr-507/chunks/MemoryVFS-CDgMAlQm.js\":\"35f6c22bed3c1428\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSCoopSyncVFS-Ca-Io_Oq.js\":\"a9a30ff33bfceaf5\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSWriteAheadVFS-C0yV3Sry.js\":\"84e9a0887e1560e6\",\"/knowledge-medium/pr-preview/pr-507/chunks/Preview-Cca0aOrB.js\":\"a831a83715cbd807\",\"/knowledge-medium/pr-preview/pr-507/chunks/SimpleOpfsFileSystem-B29nB-XI.js\":\"92e9041802f8f416\",\"/knowledge-medium/pr-preview/pr-507/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/pr-preview/pr-507/chunks/card-T8tPE82r.js\":\"f7565d1a5eda2782\",\"/knowledge-medium/pr-preview/pr-507/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-DdflSaji.js\":\"bea37c70c722f1a6\",\"/knowledge-medium/pr-preview/pr-507/chunks/freezeExtensionImports-YwfI9e4f.js\":\"07076afcf2730033\",\"/knowledge-medium/pr-preview/pr-507/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/pr-preview/pr-507/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-BJGWO551.js\":\"2b416d0d58700909\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-async-eqGwUt44.js\":\"29e1dded544d723e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BswMhFf9.js\":\"830edc6f9f608bff\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-C1pGa3Dk.js\":\"d4771bffc9d90806\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CHTBE58O.js\":\"c43d46311b233250\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CazoBx1h.js\":\"698d2eeaaab9af0d\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DgCBio6g.js\":\"9272d31291f1c348\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DoEtC0wS.js\":\"bd0db5bdda3d8784\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-bVOM1Pog.js\":\"c09f636377c34e0d\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server-legacy.browser.production-C5JHay3b.js\":\"e3613df8197c767e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.browser.production-BDmrzDuW.js\":\"aa18592cce05365f\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.edge.production-B_9ZGi5x.js\":\"d9b5ae1e46acfaf0\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-wchO1ucF.js\":\"6795dcae76d5f7bb\",\"/knowledge-medium/pr-preview/pr-507/chunks/server.browser-Cn3URvIq.js\":\"2e80cbcc454c9a88\",\"/knowledge-medium/pr-preview/pr-507/chunks/textarea-BovCjoe6.js\":\"393f483b5f61b663\",\"/knowledge-medium/pr-preview/pr-507/chunks/ui-DVyTc1qD.js\":\"d3afde7a18b13459\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-CsXRlXYY.js\":\"8c5b5244a7062778\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-async-Djy41Vm5.js\":\"943e86c20abb023e\",\"/knowledge-medium/pr-preview/pr-507/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/pr-preview/pr-507/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/src/App.js\":\"8b896cc54c4a0e79\",\"/knowledge-medium/pr-preview/pr-507/src/appUpdate.js\":\"53869f6d2196e24f\",\"/knowledge-medium/pr-preview/pr-507/src/appVersion.js\":\"e4ec6267b7815810\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/initialLayout.js\":\"13fc752721946f84\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/openWorkspaceData.js\":\"b7f41794b475e52c\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/resolveWorkspace.js\":\"861ecb2137c6dfef\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/workspaceBootstrap.js\":\"83b781b44684a697\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockComponent.js\":\"fd98000d8edad796\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockCrumbs.js\":\"0bb614c3c702b1d2\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockEditor.js\":\"f2f53d225415c0d4\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockLoadingPlaceholder.js\":\"388b8afdd45f8dc0\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockProperties.js\":\"ea8eb7dfbaf27b60\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockSearchPicker.js\":\"c7cf99ffb582ca4a\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConfirmBulkDeleteDialog.js\":\"462bec1d51c23119\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConsentDialog.js\":\"bb8819c5af49a2d1\",\"/knowledge-medium/pr-preview/pr-507/src/components/DividerHandle.js\":\"837efdbf7552f6ad\",\"/knowledge-medium/pr-preview/pr-507/src/components/DraftEditor.js\":\"8a58db1728a62556\",\"/knowledge-medium/pr-preview/pr-507/src/components/GutterPill.js\":\"187efa912805b9c3\",\"/knowledge-medium/pr-preview/pr-507/src/components/Header.js\":\"886fb9e632f988ea\",\"/knowledge-medium/pr-preview/pr-507/src/components/LazyBlockComponent.js\":\"540c57200aba85b9\",\"/knowledge-medium/pr-preview/pr-507/src/components/Login.js\":\"104839457f0b2dda\",\"/knowledge-medium/pr-preview/pr-507/src/components/SourceReview.js\":\"3cac92f2f056b25d\",\"/knowledge-medium/pr-preview/pr-507/src/components/ZoomableSurface.js\":\"3015513eba2a7fe0\",\"/knowledge-medium/pr-preview/pr-507/src/components/editModeKeepalive.js\":\"bd95f9f43626d65b\",\"/knowledge-medium/pr-preview/pr-507/src/components/hiddenCharacters.js\":\"fa34376f20d189a5\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyDisplay/PropertyDisplayScope.js\":\"df6812f5df84e6df\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"1020fcc3d1d8f157\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefPropertyEditor.js\":\"6088477f3f1be5e7\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefTargetTypePicker.js\":\"0498e51b8942f99a\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/SelectPropertyEditor.js\":\"ec45e9c5543c1961\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/TypesPropertyEditor.js\":\"e49f17df8a5c48df\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/defaults.js\":\"5eb8524a40af83c1\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/kernelValuePresets.js\":\"c5c001653c0de79b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/selectablePresets.js\":\"ef9ab6caa95b9a37\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/typesPropertyUi.js\":\"2544697beec706bb\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/AddPropertyForm.js\":\"9f5372ce29426e76\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyPicker.js\":\"00b2c28c39621f19\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyRow.js\":\"fccfa74bcf00d296\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/Rows.js\":\"508a2968b3f84897\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/actions.js\":\"baa0638dbbcefe5c\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/declarationOnly.js\":\"99061b8e712b3376\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/layout.js\":\"ac1836c988a2be6e\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/model.js\":\"6b25b304899d7d1e\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapeUi.js\":\"86e70d18ec2259df\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapes.js\":\"d037482a3b05a35c\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/usePropertyEditingActivation.js\":\"0d14b3c6765d322c\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/visibility.js\":\"134a6ea428e20ed2\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanelSections.js\":\"033b26fefab01599\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockEmbed.js\":\"bc905b681efa24b1\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockLink.js\":\"402e68a5a78729b4\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockRef.js\":\"54f1802695ff91a0\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/CompactReferenceLink.js\":\"cb02067272edd1d5\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/ReferenceLink.js\":\"5bc5f0faa56d4dc1\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuard.js\":\"401304329ba4bed7\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuardContext.js\":\"b98883437ff0423b\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/linkInteraction.js\":\"32b91e5351c31e32\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/referenceLayout.js\":\"bbd0d400e4a168a5\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/useBlockRefAncestors.js\":\"d66640e35c8362a6\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockGutter.js\":\"e11996ee3b643fa9\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockInfoDialog.js\":\"3538cb3973d6d1a6\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockReadText.js\":\"05fe3883843dcc00\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockTypeBlockRenderer.js\":\"bf45cedcac9a6a70\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BulletHoverCard.js\":\"4d107a5cffbe571a\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorContentRenderer.js\":\"de9c8fa32e192474\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"9d55903a7f98d8d1\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ColumnResizeHandles.js\":\"bc20eeee33f00a97\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"e432161404d008c9\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/DefaultBlockRenderer.js\":\"7f459d3a2487001f\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/LayoutRenderer.js\":\"27baecc9fc1a65d7\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MarkdownContentRenderer.js\":\"0fd011f8c0d558e3\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MissingDataRenderer.js\":\"13046173abf1e977\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PanelRenderer.js\":\"50fe95084a1d874b\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PropertySchemaBlockRenderer.js\":\"1e21c6f53b3dbf85\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/TopLevelRenderer.js\":\"5580b2fc17ab3691\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockGutterMode.js\":\"fa15274361b71a98\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockTitleText.js\":\"c5ff40457f1c6e8a\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/layoutRootContext.js\":\"6fd90f247d6c9a70\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/TypeChip.js\":\"177f84ccc3f43db9\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/chipStyle.js\":\"62ff62cee9c238c4\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/anchored-floating.js\":\"a8ab51ad64efe428\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/button.js\":\"57352ae3b2bc9bd8\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/card.js\":\"f022b8b00aa0ae8c\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/checkbox.js\":\"dd61cbea81dceb78\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/collapsible.js\":\"6628e451e03093a4\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/command.js\":\"1eb83c8361bf66e5\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/context-menu.js\":\"df58078b745c2815\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dialog.js\":\"9c516c11fcaacdb5\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dropdown-menu.js\":\"c3698a9726135e9b\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/floating-listbox.js\":\"787095f7a0e5919a\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/index.js\":\"0aa0b8938aee9b22\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/input.js\":\"3d90d18cb5216571\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/kbd.js\":\"fcd484193cb2a4f4\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/label.js\":\"daaa1b298601c0e7\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/textarea.js\":\"686d1264e2603c2c\",\"/knowledge-medium/pr-preview/pr-507/src/components/useEditModeYieldKeepalive.js\":\"c06039edf0d37d2e\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/BootFallback.js\":\"31ef03e10efd175e\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/FocusedRowLazyMount.js\":\"c0531e19de5115e9\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LazyViewportMount.js\":\"c3dd43813d14d56e\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LocalDbCorruptionFallback.js\":\"4452137e26542a84\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/error.js\":\"6a1c22150e170f82\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/lazyMountRegistry.js\":\"a5cb6ffe6562c729\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/suspense.js\":\"5f7c495565e5a422\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/CreateWorkspaceDialog.js\":\"f15dc3c936704731\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/PendingInvitations.js\":\"ee28647c0507f51a\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/SyncProgress.js\":\"12bc1b075946b720\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/UnlockProgress.js\":\"df8b8c11c1ab67a8\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceKeyGate.js\":\"afb906fbd6fe06d6\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSettingsDialog.js\":\"bedf39e17f8ae2f3\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSwitcher.js\":\"f9626eade0f591c0\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSyncGate.js\":\"a4d26bd44baff26e\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlow.js\":\"bc5e7d5ef02e6f96\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlowHost.js\":\"60e9b3a053e1681b\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/EncryptionSection.js\":\"b8dae72e6f4567cc\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/attachmentPrompts.js\":\"a4e5ba22b4aa3f18\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/bundleFolderPrompts.js\":\"018e38d661ca0129\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowDeps.js\":\"70ddc6b1c693d5ea\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowStore.js\":\"582f7f12eb6e9309\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/flowUi.js\":\"bb080ae67140c987\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/useConversionRun.js\":\"05b825416cb534a5\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/keyUi.js\":\"70b33a2f2bc1b24c\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnKeyLoss.js\":\"c8266fa232b52e7e\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnServerE2ee.js\":\"bc1b9a67975f2c01\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/workspaceUnlocked.js\":\"0cbfbbad0f09973e\",\"/knowledge-medium/pr-preview/pr-507/src/context/backgroundSubtree.js\":\"7ec48d547d84b3ae\",\"/knowledge-medium/pr-preview/pr-507/src/context/block.js\":\"3ada2f37ca7d71ad\",\"/knowledge-medium/pr-preview/pr-507/src/context/layoutWsContext.js\":\"ca929adee781068a\",\"/knowledge-medium/pr-preview/pr-507/src/context/propertyDisplay.js\":\"113910f09e46c100\",\"/knowledge-medium/pr-preview/pr-507/src/context/repo.js\":\"17779db33d785ecb\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasClaim.js\":\"7ff3383faff057cf\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasSeatNamespace.js\":\"1d1ff2ceda39bed2\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockData.js\":\"ed1f5df7dc5524f4\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockType.js\":\"74dc8a58bd0f0f91\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/changeScope.js\":\"1e0330e1134deb6e\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/codecs.js\":\"bf72715a6c5c787e\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/derivedData.js\":\"277b886abbca5de7\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/errors.js\":\"2641251e9173a5ef\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/events.js\":\"8fdec23e0b17fffe\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/handle.js\":\"340292007ba558e0\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/index.js\":\"3b4045a7288302ff\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/mutator.js\":\"b1f1f89ef4e8b11c\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/processor.js\":\"5155fe07bd38db75\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/propertySchema.js\":\"56e8f3aeca1762fc\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/query.js\":\"9bd098213bafade2\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/sameTxProcessor.js\":\"9c2d2297328fba45\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/schema.js\":\"340292007ba558e0\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/tx.js\":\"340292007ba558e0\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/typedBlockQuery.js\":\"f3342442962a0fee\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/user.js\":\"72409d305faa3e7d\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresetCore.js\":\"64cd43ab214e2a96\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresets.js\":\"a72bf65d01a343c6\",\"/knowledge-medium/pr-preview/pr-507/src/data/attachmentCleanerIOVerb.js\":\"338144d96cf8b639\",\"/knowledge-medium/pr-preview/pr-507/src/data/block.js\":\"a8fa73451c30e8e3\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockCache.js\":\"09bee16deaa7960e\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockId.js\":\"ea6ee314b37f49e9\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockLiveness.js\":\"036b98041d009997\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockMerge.js\":\"38c17916a8651fe1\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockSchema.js\":\"efa7731a0131ed0c\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypeLookup.js\":\"4e318276c9d917e2\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypes.js\":\"29f4909c834d54ab\",\"/knowledge-medium/pr-preview/pr-507/src/data/childrenView.js\":\"1b720308316dc492\",\"/knowledge-medium/pr-preview/pr-507/src/data/clientContext.js\":\"277f8ad29d5cfa44\",\"/knowledge-medium/pr-preview/pr-507/src/data/dbFileSiblings.js\":\"0f237114ee96ed58\",\"/knowledge-medium/pr-preview/pr-507/src/data/definitionSeeds.js\":\"86d6c4e85d007da3\",\"/knowledge-medium/pr-preview/pr-507/src/data/derivedIds.js\":\"8e6d94784feff5f6\",\"/knowledge-medium/pr-preview/pr-507/src/data/drawnSubtree.js\":\"bba1e3376a76c95a\",\"/knowledge-medium/pr-preview/pr-507/src/data/facetBridge.js\":\"b90c90287b059388\",\"/knowledge-medium/pr-preview/pr-507/src/data/facets.js\":\"ca235017fa1b0e95\",\"/knowledge-medium/pr-preview/pr-507/src/data/globalState.js\":\"950d16f85318c905\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/aliasClaimRederiveProcessor.js\":\"0cb8681372d44e73\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/ancestorBatch.js\":\"b8947217caf8f8dd\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/blockTypeTypeifyProcessor.js\":\"447d80aa9d323fe6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/clientSchema.js\":\"fbc90e8d57a39722\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/commitPipeline.js\":\"57759d15f9dfbc68\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/devAssertions.js\":\"b574fb1b637452d4\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/firstSync.js\":\"970bec6c8e355ae4\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/freshInitialLoad.js\":\"737c8a9775f8ffe2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/graphBackfillClaim.js\":\"debcffe98dc32f12\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/handleStore.js\":\"d8c62ba63507dba6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/idleMarkerJobs.js\":\"eaf9abd9e3f78be7\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initialDownload.js\":\"6cd3fddbed33fd81\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initializeClientDatabase.js\":\"886a9f589acf8ed6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/jsonCanonical.js\":\"11c020051b6be854\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelInvalidation.js\":\"17016b4227c7ac5e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelProcessors.js\":\"ededa82de8793840\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelQueries.js\":\"b7d33a403302996f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/mergeTypeMembershipProcessor.js\":\"199312b540695b09\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/normalizeReferencesProcessor.js\":\"8da68d8240b53a38\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/paneInteractionInvalidation.js\":\"e05d459695b2ad85\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/poolInstrumentation.js\":\"71ea642d125188a2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/processorRunner.js\":\"0d3856ddeaadf59e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyCellBackfill.js\":\"6813f971f4513aa2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildMint.js\":\"fc77e725db902faa\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildrenProcessor.js\":\"afc3fcd4e207c860\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionChangeProcessor.js\":\"9e1798e950ba7bfb\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionSynthesis.js\":\"33a0b9a8bd6440e2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyEditRefusal.js\":\"2b7e21a063ffd887\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyKeyScan.js\":\"71e3136c146e3531\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertySchemaResolution.js\":\"68b1abf7fbb3c4dc\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyValueEdits.js\":\"a277d274268f41df\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/raiseProtocol.js\":\"1da4de3b144ffe47\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readBatch.js\":\"f7a879abbb680d9c\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readerCatchUp.js\":\"12086704adbb9f89\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/refProjection.js\":\"d70eb10b17c545fa\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetLookups.js\":\"aa26acf6c32588f3\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetProcessor.js\":\"7a338a23a0ee7fa5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/replayMerge.js\":\"1cf58a2e43ca42c8\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/sqlBinds.js\":\"d991e3897f7dea55\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"8a75071138aeba70\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/arrivalProcessors.js\":\"d284109113afa047\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/invalidate.js\":\"1d0db3b17f63e39f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/materialize.js\":\"5574dc3c2a02d065\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/observer.js\":\"3362c762e747f00a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/reconcile.js\":\"d14819d7c479ab94\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/timingMetrics.js\":\"85bbb3bd1c20942a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/treeQueries.js\":\"f72c9c2fb5afee0b\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txEngine.js\":\"c48c839e7f2f12d7\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txSnapshots.js\":\"a04602a384601388\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/typedBlockQuery.js\":\"5a12f294596c28f8\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/undoManager.js\":\"04c4f4e5b2702a64\",\"/knowledge-medium/pr-preview/pr-507/src/data/invalidation.js\":\"2265b4585fb7300b\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelDataExtension.js\":\"0d2a65b8660212b7\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelPage.js\":\"d9c92c49be24f996\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelValuePresetCores.js\":\"b1b70fd2172f8d0b\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbCorruptionSignal.js\":\"bec333be7b6c72c4\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbStorage.js\":\"fc7e00c613c05ca8\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbVfs.js\":\"33a1a4cc8ee4d9aa\",\"/knowledge-medium/pr-preview/pr-507/src/data/localSchema.js\":\"cc3bca2c83c9e087\",\"/knowledge-medium/pr-preview/pr-507/src/data/maintenance.js\":\"74aca20e3ca0ae9d\",\"/knowledge-medium/pr-preview/pr-507/src/data/mergeProperties.js\":\"656a771a0429ec0e\",\"/knowledge-medium/pr-preview/pr-507/src/data/metricsConsoleHook.js\":\"36a8c5c2b682af98\",\"/knowledge-medium/pr-preview/pr-507/src/data/migrationsPage.js\":\"d1bf1325a6987c3d\",\"/knowledge-medium/pr-preview/pr-507/src/data/mutators.js\":\"ab9598db309f51b1\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKey.js\":\"65b07722502131c0\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKeyPlacement.js\":\"463a983fd6f5b5f7\",\"/knowledge-medium/pr-preview/pr-507/src/data/outlineSurface.js\":\"1928caf6311681ea\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingEditorContent.js\":\"6af235005ec92603\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingUploadsSql.js\":\"ac028601b3d32d94\",\"/knowledge-medium/pr-preview/pr-507/src/data/pluginStateExtensions.js\":\"47ac86ee803bfcca\",\"/knowledge-medium/pr-preview/pr-507/src/data/powerSyncLogger.js\":\"b31fceebd694e533\",\"/knowledge-medium/pr-preview/pr-507/src/data/projectorRuntime.js\":\"60b7cf8b44c2d4c2\",\"/knowledge-medium/pr-preview/pr-507/src/data/properties.js\":\"92aa81035b805634\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertiesPage.js\":\"88e293240bffbde6\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyChildren.js\":\"697f797e0f689fcd\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionFanout.js\":\"73c50efa5eeb6474\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionMetadata.js\":\"dc846a3e5074a851\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionRegistry.js\":\"d2a7e5426f487725\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDisplayMode.js\":\"3d14c3ae42fd2328\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyRowCreation.js\":\"cf5efed7fa95e640\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySchemaCreation.js\":\"44ebd063a7f3b103\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySeeds.js\":\"4f06c76abbb8579c\",\"/knowledge-medium/pr-preview/pr-507/src/data/recentsPage.js\":\"a5bf8327b2864080\",\"/knowledge-medium/pr-preview/pr-507/src/data/refTargetComparableProperty.js\":\"ff65df376b3dc5c9\",\"/knowledge-medium/pr-preview/pr-507/src/data/referenceBlock.js\":\"9811bb242c929087\",\"/knowledge-medium/pr-preview/pr-507/src/data/rejectedUploads.js\":\"bf2344fa980396e0\",\"/knowledge-medium/pr-preview/pr-507/src/data/releasePowerSyncConnection.js\":\"2c4429f2936a3167\",\"/knowledge-medium/pr-preview/pr-507/src/data/repo.js\":\"b894ff4baeba46a9\",\"/knowledge-medium/pr-preview/pr-507/src/data/repoProvider.js\":\"c7327e1863c981e2\",\"/knowledge-medium/pr-preview/pr-507/src/data/rowProperty.js\":\"127bec2d4e103a55\",\"/knowledge-medium/pr-preview/pr-507/src/data/searchFilter.js\":\"67243112b5d26eee\",\"/knowledge-medium/pr-preview/pr-507/src/data/seedIdentityLedger.js\":\"5382a12991ec53fd\",\"/knowledge-medium/pr-preview/pr-507/src/data/stateBlocks.js\":\"98b8f7bbc5ad85a4\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralEditPolicy.js\":\"733cf3f00b04d929\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralInsert.js\":\"0e4ac847f193d6e2\",\"/knowledge-medium/pr-preview/pr-507/src/data/subtreeDelete.js\":\"ff9f1291f27d361d\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncStreamLock.js\":\"23f2a2b5d01a687a\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableSqlRecognizer.js\":\"1eb6eff97cf4dc21\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableWriteGuard.js\":\"d7a4785fd60c3bc7\",\"/knowledge-medium/pr-preview/pr-507/src/data/targets.js\":\"12adb82a9de42682\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeColors.js\":\"d0634cdef578ccb5\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionMetadata.js\":\"8c2a3780fff44246\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionRegistry.js\":\"4280e736de59a5a2\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeExtraction.js\":\"d4bdb91b0c06cacf\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeInitialValues.js\":\"961b74c955afdf65\",\"/knowledge-medium/pr-preview/pr-507/src/data/typePropertyGroups.js\":\"638cd4843a00da70\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeSeeds.js\":\"ea8ada589587a32d\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeTagger.js\":\"c7d98f78e2422061\",\"/knowledge-medium/pr-preview/pr-507/src/data/typedRecords.js\":\"640a40da5da7a733\",\"/knowledge-medium/pr-preview/pr-507/src/data/typesPage.js\":\"0719c61e55eeba55\",\"/knowledge-medium/pr-preview/pr-507/src/data/userPrefs.js\":\"3378dbbfa583e79d\",\"/knowledge-medium/pr-preview/pr-507/src/data/userSchemasService.js\":\"c8e6b25c807907e9\",\"/knowledge-medium/pr-preview/pr-507/src/data/userTypesService.js\":\"93c17eeffea9ce88\",\"/knowledge-medium/pr-preview/pr-507/src/data/valuePresetRegistry.js\":\"c552467929c89ade\",\"/knowledge-medium/pr-preview/pr-507/src/data/visibleChildren.js\":\"5ae179e36cea5f73\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceConversion.js\":\"fe71ec7a936342e1\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceFirstSync.js\":\"56d2f758d17dfb66\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceIdNamespace.js\":\"290e29a039691e01\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceSchema.js\":\"672b9da5bc668ba3\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaces.js\":\"ccdf1eed61cef5bc\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadLog.js\":\"9c6e9db24493cc9f\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-507/src/editor/BlockPasteShellDecorator.js\":\"6246e2b83ce70e0f\",\"/knowledge-medium/pr-preview/pr-507/src/editor/atTrigger.js\":\"a700d53e9aff020e\",\"/knowledge-medium/pr-preview/pr-507/src/editor/autocomplete.js\":\"4c087006adcab1d9\",\"/knowledge-medium/pr-preview/pr-507/src/editor/codeMirrorExtensions.js\":\"8921ded4c6249a91\",\"/knowledge-medium/pr-preview/pr-507/src/editor/contentFlush.js\":\"fae175bded1a1639\",\"/knowledge-medium/pr-preview/pr-507/src/editor/defaultInteractions.js\":\"3ae85b2b53d86a5f\",\"/knowledge-medium/pr-preview/pr-507/src/editor/editSettleSignal.js\":\"55cd824639f143cc\",\"/knowledge-medium/pr-preview/pr-507/src/editor/insertImage.js\":\"417e0f80313aa789\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceCompletionRange.js\":\"8edd2fd7c424eca2\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceTargetTypes.js\":\"04ae6aa0fbcbf55e\",\"/knowledge-medium/pr-preview/pr-507/src/editor/syntaxContext.js\":\"eed390deadaeb98a\",\"/knowledge-medium/pr-preview/pr-507/src/editor/triggerMatch.js\":\"3f7c315fea9cddda\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/AppRuntimeProvider.js\":\"7d2ea295e986d69b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/BlockFocusShellDecorator.js\":\"3e214b571e02f605\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/ExtensionRenderBoundary.js\":\"4ffab851fd15c256\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/PanelContentRecovery.js\":\"2af99758aa0c5824\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/apiCatalog.js\":\"ca8331a93524f7fa\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/appRuntimeController.js\":\"515e706913966efa\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/approveExtensionHere.js\":\"e88360dd8d443858\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/armedCutAppMount.js\":\"6beb0b6eaa036751\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/batchableKeyedStore.js\":\"a1f55ac987421ef4\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockInteraction.js\":\"e0ebd97872c7a837\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockSelectionAction.js\":\"9491de9a3d72b06e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/buildApprovalRecord.js\":\"b7c0ac7400fde606\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compileExtensionModule.js\":\"bf200ec1c4c8e95e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compiledModuleCache.js\":\"67054f0d7fee10e1\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/confirmExtensionApproval.js\":\"a27c237da13b6007\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/continuousGestures.js\":\"bcc5c72c18580e5f\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/core.js\":\"313a7bea42621532\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/defaultRenderers.js\":\"84e557c347527ab9\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/definitionFanoutAppMount.js\":\"c1ce4f20a135509c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dialogAppMount.js\":\"436a6fd879b62332\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensionSeeds.js\":\"ea6482713af6779c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensions.js\":\"3fe580b9575132df\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/exampleExtensions.js\":\"80cef335342552ff\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionApprovalStatus.js\":\"7b66272245ad4341\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionImportPolicy.js\":\"5eb4c524e4b1f991\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrorToast.js\":\"61acf30c39772550\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrors.js\":\"b3c9280d26153c78\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLookup.js\":\"63dff73274c9a4e1\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionToggles.js\":\"3346b8d9710d5799\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionUtilitiesCss.js\":\"ce5b7165eb8502e7\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionsUnderReview.js\":\"0e8426334a364f63\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/kernelPageDeletionGuard.js\":\"cfb6bacfea898aba\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/liveRuntime.js\":\"598161edd1fc2093\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/normalizeExtensionSource.js\":\"3229398cbdeb66bf\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/openExtensionsSettings.js\":\"05b5762f0e3041ca\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/overridesCache.js\":\"f9be20638595e193\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/pluginIds.js\":\"95526ed48c191ff3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/processorRejectionToast.js\":\"eb18054ecbc0c81c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeActions.js\":\"ea88ab383167aae9\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeContext.js\":\"e6784cd4d75cfbe6\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticAppExtensions.js\":\"a7217c58f7d2467d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticDataExtensions.js\":\"4abefef47178fed4\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/toastAppMount.js\":\"463be88d5749d001\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/transpileExtension.js\":\"ad24933029a75060\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useOverrides.js\":\"8203ea961805c4d3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useShortcutSurfaceActivations.js\":\"d35cb236d1844c12\",\"/knowledge-medium/pr-preview/pr-507/src/facets/discoverToggleTree.js\":\"f9e53044db41491c\",\"/knowledge-medium/pr-preview/pr-507/src/facets/facet.js\":\"5e15e5fac2201ccb\",\"/knowledge-medium/pr-preview/pr-507/src/facets/resolveAppRuntime.js\":\"2ab8045fab36de9f\",\"/knowledge-medium/pr-preview/pr-507/src/facets/runtimeEvents.js\":\"65d3baede8ac8d97\",\"/knowledge-medium/pr-preview/pr-507/src/facets/togglable.js\":\"c8ee7dd44a2683c7\",\"/knowledge-medium/pr-preview/pr-507/src/facets/variantFacet.js\":\"f949bf014485db83\",\"/knowledge-medium/pr-preview/pr-507/src/facets/verbFacet.js\":\"874c4b51a89ea5d9\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/block.js\":\"709c8c4e304c87a2\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/focusedChild.js\":\"4496a18f1da68122\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/propertySchemas.js\":\"c2759e701b23b126\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/typeRegistry.js\":\"06e607b29da87795\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAncestorCrumbs.js\":\"e9ae28403539ddcc\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAutocompleteListbox.js\":\"e5792e9420153b2c\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedSearch.js\":\"c898d653253b4aea\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedValue.js\":\"298c83add4e1e0d1\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useFacetValue.js\":\"b1f8926be423afe6\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsFocalRender.js\":\"66383889a821f1eb\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsReadOnly.js\":\"b7ede12046255c1f\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMaterializeBacklog.js\":\"c667c1497fdf434a\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMinuteClock.js\":\"af8ecd639c63ae68\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePanelLayoutProjection.js\":\"62ecd59e5be90837\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePendingInvitations.js\":\"3c95f2216a9118ab\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRendererRegistry.js\":\"8d3141912e233756\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRetainedFieldRows.js\":\"733fdbc35bfe5a86\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useWorkspaces.js\":\"df00355aec59e841\",\"/knowledge-medium/pr-preview/pr-507/src/lib/utils.js\":\"ba0514899a42747b\",\"/knowledge-medium/pr-preview/pr-507/src/main.js\":\"d9fdee2a7bb823df\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/MarkdownImage.js\":\"8d2cb055e6b5fe30\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/blockSeparators.js\":\"b68d81e1783c3420\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/context.js\":\"cd4c1347739fb8fd\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/defaultMarkdownExtension.js\":\"3755ba793aab06a9\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/extensions.js\":\"73530d9d7037d75b\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/renderMarkdownHtml.js\":\"309d82b862126ef4\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceLines.js\":\"d6e9ebadc446b86c\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceSpan.js\":\"49e08306402bd7b4\",\"/knowledge-medium/pr-preview/pr-507/src/minimal-editor.js\":\"3206429072b040b2\",\"/knowledge-medium/pr-preview/pr-507/src/paste/armedCut.js\":\"a6f4e14263c629a0\",\"/knowledge-medium/pr-preview/pr-507/src/paste/captureMediaVerb.js\":\"7b73f3d91d7c4a5b\",\"/knowledge-medium/pr-preview/pr-507/src/paste/clipboard.js\":\"fde73a7f104f77b0\",\"/knowledge-medium/pr-preview/pr-507/src/paste/decision.js\":\"26f509070e9abdde\",\"/knowledge-medium/pr-preview/pr-507/src/paste/operations.js\":\"b3faa8a1f046635a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/AccountHeaderItem.js\":\"8787f897fe80c94d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/index.js\":\"06c611a1a4e38b26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"79281c141acd05e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askAgent.js\":\"78cc39758effd9a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askedStore.js\":\"4a35f2f20f3ecbe3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"c732b603aa41c35f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/chipState.js\":\"81aafa79b75f1b23\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/dataExtension.js\":\"faca4e3fac374554\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/index.js\":\"cac4eec3b4010131\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"beabc46b54e969a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/retryAgent.js\":\"34dde9f801d8f040\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/schema.js\":\"97ed5b8f519b0038\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d0b93df9ed686c26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/BridgePairingDialog.js\":\"3b4d803d911456b1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/addMedia.js\":\"dfab330407bda6b1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9127bb7d6f76c68f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/block.js\":\"5fc7f1e69c20e171\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/context.js\":\"8a7f6bc122904287\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/displayIds.js\":\"22d304f64a85a4df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/index.js\":\"9c6942a358ee257a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/outline.js\":\"2ebbabc5dd355ed9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/properties.js\":\"69f05dac8a97c3f3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/refs.js\":\"d6e602518a0dee4c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"94e90eaa27c328ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/search.js\":\"87b5c85385ffc3c8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/shared.js\":\"4d53f6d2e020ee8a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c07450163854d3e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/text.js\":\"8b80d6d791a55294\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentWrites.js\":\"63d8cfe664c18ebe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/authoringCatalog.js\":\"49645803188e0f33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/blockRefTargets.js\":\"db15235d5ae122ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridge.js\":\"87f4c0fdc9c6bb6c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridgeLoop.js\":\"5462a2b5ff4ca846\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/changeHistory.js\":\"7babb2d99c810c95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commands.js\":\"ba2ee36335220c78\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commentsCommands.js\":\"8b5b6a83705b58e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataExtension.js\":\"edbb5b22588a0328\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataModelGuide.js\":\"d6f7548ef627e2ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dayPropertyInputs.js\":\"210fb9e89ce9eb54\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/describeRuntime.js\":\"f44f20f8f65e1b85\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/extensionLint.js\":\"04af23820b99bd76\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/grainAudit.js\":\"f02885fcb6568824\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/healthCommand.js\":\"3a6c4491eeb03b63\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/index.js\":\"becdefcc075a28ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/presetIdentity.js\":\"ff4178524c652519\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"5a3f96fc43d62c7c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/readMedia.js\":\"eac108d83709b6b0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/schema.js\":\"aa2e6767ec619733\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/serialization.js\":\"2f20298fcd19c0cb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/targets.js\":\"936f154cfc447e07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/tokens.js\":\"e6da3f7375d660aa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/watchEvents.js\":\"796f20b3b972ccac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/workspaceGuard.js\":\"b5fe9c1c9d4c1440\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/writeCommands.js\":\"f7b2c79b652149b6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/AliasCollisionToast.js\":\"d7d1f6da74ab657f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/DuplicateNameBanner.js\":\"c9b70f52ab66a98e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/collisionMerge.js\":\"5b23b9e1ca9e18bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/dataExtension.js\":\"693beaa88675b572\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/index.js\":\"82d85827f9397362\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/mergeCollisionAction.js\":\"bdffaf503397616e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/pageStyling.js\":\"be573772b1d2d07e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/rejectionToast.js\":\"c9dc2063cc12ad5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/syncProcessor.js\":\"047baef989b9756c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/actions.js\":\"aaf264a320f7a58b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/addComment.js\":\"f1f61c5f32015829\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchor.js\":\"74010616c7a12b86\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchorState.js\":\"72b6859e6c4fcdac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentCard.js\":\"540ae9f5e78204cd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentLinks.js\":\"61e61a409c6d7ce1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentMoveActions.js\":\"859d1a92ed6d8967\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentTargetPicker.js\":\"a8a0870e3cf030f8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/confirmThreadDeletion.js\":\"71b024407b63be50\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/container.js\":\"e2c1c91903766289\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/dataExtension.js\":\"ea6a57e8abe16154\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/deleteComment.js\":\"970837e7c3fbe6dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/highlights.js\":\"3096a1edb58b0a48\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/index.js\":\"42e706a418206e4a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/linkedCommentsPill.js\":\"1c45af7ed2469d4d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/margin.js\":\"f29a5fa424676e77\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginAnchorLinks.js\":\"5d5ceb6f83059895\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginSchema.js\":\"ebb1ea2a7b81abd6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/newComment.js\":\"5c3c67701c66e804\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/placement.js\":\"999bbd291c2e82d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/queries.js\":\"8319a105d1c83243\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotePosition.js\":\"c079696363bc321d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedIn.js\":\"b19203d84bef6a8c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedRange.js\":\"674c60831238f879\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/rangeRefs.js\":\"c7d7620b42f67243\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readHighlights.js\":\"3bb2324913b7dfe8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelection.js\":\"142cd12fe2fb298e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelectionUi.js\":\"b86c1c62805f45ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/reanchor.js\":\"248e6eed86acea6f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/schema.js\":\"ad36f67abddde4da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scope.js\":\"2d51bff1960ebbb7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scopeThreads.js\":\"40ce9fe0cb6acc8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/splitRetarget.js\":\"63938e03b0d0d412\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestionCard.js\":\"0f2e2675a49b147c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestions.js\":\"d8279f7cba30d797\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaries.js\":\"b2600a7e4212a330\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaryBatch.js\":\"1237bc4cb7868c7c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/surface.js\":\"d8e4f1714ab15909\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threadNavigation.js\":\"9cc5df2997440134\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threads.js\":\"a634d790a9809d4e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/ui.js\":\"25754a3508d46657\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/uiStore.js\":\"a1dde5d995b2f7a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/appIntents.js\":\"f226dc27b837b4a2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/confirmSharedContent.js\":\"9017a460d4051b61\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/index.js\":\"27fa8199998dbc4a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/index.js\":\"12fe6d23a36d746f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/status.js\":\"e28eb39486a803ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"c508f8ee0d350aa4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaBlockRenderer.js\":\"7acd91215db7591a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaDownLaneReplicator.js\":\"47a94b4bfcc8fe8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaUploadReconciler.js\":\"b850658e86b7947e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetDownLane.js\":\"f54341bd7103e951\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetResolver.js\":\"892906a8d1e3ce7d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetUpload.js\":\"f28bf251ab0fe7d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/attachmentCleanerIO.js\":\"8d19401310115e49\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8b71c070d9c164c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/blobStore.js\":\"9907b0de3f478f6c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/browserMedia.js\":\"c5e0b8743019b3d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/byteStore.js\":\"106972152d90b8a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanerIO.js\":\"0d5e8399d387b7b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanupAttachments.js\":\"40dda00071f24d0a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/dataExtension.js\":\"f13995bc572352f4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/downLane.js\":\"049bca32fd112522\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/index.js\":\"1dc283e1da806749\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/insertImageContribution.js\":\"89deb89a486361e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneArming.js\":\"416028beee1c999e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneLock.js\":\"18095fd83f809968\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaBlock.js\":\"dcb8e98418e7fe7b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaCapture.js\":\"7b27750c0d8f16c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaLanes.js\":\"6997cb1b5f4996f5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewers.js\":\"5017313091c0356d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewersFacet.js\":\"e72a5a56d0c23e79\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/pasteCapture.js\":\"5fe89bbce39d3282\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/resolver.js\":\"ea9042e0c893ac36\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/retryUploadsAction.js\":\"0ae1901d8316c843\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/storagePaths.js\":\"2424ba6bf1acb5a2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadDrain.js\":\"38f97ae60ef3dd25\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadLaneStatus.js\":\"8f178d1d30f7691a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadReconcile.js\":\"0bd0423b9b04edf8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadRecovery.js\":\"c9c11ff96965ad90\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadStore.js\":\"684cd7c76a8545c8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/useAssetObjectUrl.js\":\"7c972a0634487933\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"40a8e1e956ba59a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksViewSection.js\":\"994feeea1a084835\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/facet.js\":\"b4b3680c91b0177b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/index.js\":\"0e2a2a1fd29b780a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/prop.js\":\"1d2a3985ad4af155\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinkFilters.js\":\"10b5fa4f75bca793\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8b5b05cf62d2f772\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BlockEntry.js\":\"7c0fcca352dafe18\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/LinkedReferences.js\":\"1bc094570135d581\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"1266a2d5ce7872af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dailyNoteDefaults.js\":\"dc251487827a9b2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dataExtension.js\":\"d81af69b04058ce0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/edgeExclusions.js\":\"20ed62fdc969836a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/filterProperty.js\":\"7e8dc4a8d5b975f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/index.js\":\"563dbb87c46c0f1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"d4d6c08e4a4f374e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/applies.js\":\"4abd04004930e47e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/countQuery.js\":\"0ed61cfb2a3a3b12\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/expansionStore.js\":\"aa1a8cc84f40b378\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/index.js\":\"e54e4df85a9e3e41\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"4571b4d1c54b5913\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/presentationInvalidation.js\":\"3a6aa7385de1e9e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyEditorOverride.js\":\"a6e99b8d551fa34a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyFilter.js\":\"80218304326d4f9d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/query.js\":\"9574c2b0c68ffad3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/resolveFilter.js\":\"a15c0651f7fd0572\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sourceBatch.js\":\"5cbc5cee64d04f80\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sources.js\":\"c748603118e12ab9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useBacklinks.js\":\"743fa10f978d8358\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6363b7b9fa5d4cd1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayCelebration.js\":\"ea09b749d673c94d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayOverlay.js\":\"7ab07982246c9fcb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/gate.js\":\"b2a1959ce13e2fe6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/index.js\":\"0e65955714bb0f72\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/wolfTheme.js\":\"96281222ef1a4100\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/BlockDragLayer.js\":\"607254ce1e4c7059\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dragController.js\":\"df7b01e100d40485\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dropTarget.js\":\"720165777d49b2e5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/index.js\":\"03302e6f1a8d9bd7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/projection.js\":\"c1290261aef80154\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/BlockMetaCard.js\":\"116f7a1b979e4c56\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/index.js\":\"d881ca11bacce437\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/AddTagDialog.js\":\"1f10c5b393eda44b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"cfa0f4036ffeb9c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/TagNameIssueHint.js\":\"06d05c2c31dd8cc1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/addTagAction.js\":\"dafd8cde14c7fd69\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/appendTag.js\":\"f8c62458cdf1244f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/config.js\":\"9e445176b6c5a002\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/dataExtension.js\":\"563fe480a6b56f50\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/index.js\":\"957d24c989f8e14f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/propertyEditorOverride.js\":\"f7bba44dfafdc285\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbList.js\":\"94b8169209911e6c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"a89c64390dab9a6a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/Breadcrumbs.js\":\"a7129de7d0279e04\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"f1ad9e66e109e3c2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"194638689180daa5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/index.js\":\"49c881a62381bf6b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"9ddd668db2ebe31e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/CharacterCountItem.js\":\"1858694ad3170af9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/ProfilePropertyEditor.js\":\"bb23aa2da85abcda\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/actions.js\":\"45f24e878e3408d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/blockType.js\":\"c582f622f672765a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/charCount.js\":\"de631e7eb2925623\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/dataExtension.js\":\"de4ca0bcf78a6093\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/index.js\":\"ac9761d21d225bd9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/profiles.js\":\"749172a314a8df07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/properties.js\":\"dfc8948763702212\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/subtree.js\":\"e32febe423513444\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/textCounts.js\":\"aca772ea7f85d7e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/colemak-keybindings/index.js\":\"eca583720a80fb3a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/CommandPalette.js\":\"42575b76897b2cb8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/HeaderItem.js\":\"f205ab1455dc1eb0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/context.js\":\"1c29bd35d41f4267\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/index.js\":\"32d30b6ac7fe02c1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/selection.js\":\"d07762c2837d32c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/toggleStore.js\":\"77dd6abadb3eace6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/useCommandPaletteActions.js\":\"d364522760160b24\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ContributorBadges.js\":\"5515ddb5528ef514\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ProfilePicture.js\":\"003c8492bf94b210\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/author.js\":\"6032f086ffd2022d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/codeMirrorExtensions.js\":\"149e4cadb63473ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/dataExtension.js\":\"a6f595c7962a500b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/index.js\":\"f2a26e61064743bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/mentionAutocomplete.js\":\"29693d1a78b509ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/processor.js\":\"02fbfbec5c506a0c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/profiles.js\":\"a9bf12d7321775ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/queries.js\":\"259612144fc8bbf7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/schema.js\":\"84d471af802c42b6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/useCommentAuthor.js\":\"bd1e7f7ccf19298c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4cd1876b9b25da5e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/followOrigin.js\":\"8e2e68068a20092f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/index.js\":\"1225e92bfa9d04e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1610b9e88a23c932\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"ada41fe68d8e67d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/CalendarGrid.js\":\"2900be9d32dc2528\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DailyNotePicker.js\":\"e5cd88290c1d3783\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"920879dbf6608c43\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateNavDecorator.js\":\"32cd5d1b83596e19\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateScrubOverlay.js\":\"75684eafdeb4fecf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayPropertyControl.js\":\"2e4e12bef8ac78d4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayValueReferenceControl.js\":\"b69488e92ff0efc4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/HeaderItem.js\":\"69ff5e7435f6db17\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/ReschedulePicker.js\":\"94ab3fee64834243\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/SpreadDatesDialog.js\":\"2fdb7775ff46e84b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/actions.js\":\"748b3920a3b769b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/blockDateAdapter.js\":\"7d3f9046e40f8cf9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/calendar.js\":\"4da89a2d4b981a61\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dailyNotes.js\":\"c73f64b0685e25ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dataExtension.js\":\"cb0daba4e7d8d5aa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubActions.js\":\"45345da8f38de562\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGesture.js\":\"13dda378a1c63c18\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0ebf108ca1bb9cff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubRecognizer.js\":\"1593bf6cc5c2d4d6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayProperty.js\":\"8f72f19ad5afd29f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"fabcee540502a976\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/deletionGuard.js\":\"8b0eeb3d44361a39\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dueQuery.js\":\"e00b9f611d72e29d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/index.js\":\"b2ecb1fa05580d1f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/landing.js\":\"10f4a9a7d9c421bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/localSchema.js\":\"2fdc0d5ae7c19f08\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/referenceDateAdapter.js\":\"cb6c6da1f0870487\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/rescheduleAction.js\":\"e574549f73d1c2a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/schema.js\":\"4407e9f524df73cc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadBlockDates.js\":\"ec2be2b5d9757291\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadDatesAction.js\":\"d8e04b7937a10de8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/today.js\":\"be6318edf8ebd6d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"44685ec47382ad4c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"d9d19f006d7440c1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/audit.js\":\"481e9ab0019d2374\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditAction.js\":\"d9653b63d36966f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditRanges.js\":\"da5a6de8ba817db4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/diagnosticsSource.js\":\"208bd8d421315ae8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/divergenceScan.js\":\"e1f544072388ae71\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/index.js\":\"b5159d481762ebff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/propertyChildrenChecks.js\":\"19ebd9d3a7b59bda\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/referencesMirror.js\":\"e478d76bd9cb644d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/rowJson.js\":\"f185b8226052afb6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/schedule.js\":\"968d7610daeb4605\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/store.js\":\"338d8df41e7edc07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/action.js\":\"7df72433c9c0df03\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/index.js\":\"f7037bd02f1d414b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/plugin.js\":\"ca18da3bf1baace8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"1091c92a0e2cb1f1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/actions.js\":\"b3c0db66b57f9713\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/changeMarker.js\":\"8427dae13714d495\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/diagnostics.js\":\"44fabce8fa534592\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/fileSystemAccess.js\":\"a974871abce4edd0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/filenames.js\":\"bbaf6ed9c1d8514e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/index.js\":\"507f6c3dbe7f406a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/mirror.js\":\"c60ba204a720808b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runLock.js\":\"a5a2fb8cdf1a5574\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runtimeHealth.js\":\"0da502ee7dfcb285\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/schedule.js\":\"6d28fd7a2da95f6a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/store.js\":\"ce60a724b573fb2f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/index.js\":\"10197b4f5242dbad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/themes.js\":\"100c6456a31e1bae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/facet.js\":\"42101941aec98bf6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/useDiagnostics.js\":\"e2a340d2688a28ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/dismissals.js\":\"477d54e5c1aa24bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/index.js\":\"d1e75531d90ecbf4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/status.js\":\"3e4f70012c8422e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/store.js\":\"78c0c7505e606ec9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"77aa846269995432\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsSettings.js\":\"54bc0b963fcfc4cc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/actions.js\":\"5ca1786dffd72667\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/config.js\":\"a65b8aea4688f44e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/dataExtension.js\":\"1e313292362d4217\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/effect.js\":\"f40c85bc4f1f7b44\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/index.js\":\"a681676235939152\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e16e74bc0abee917\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/useToggleTree.js\":\"5f37180e5d9a77b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/ExtractTypeDialog.js\":\"0ab7c818f20c78cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"61060c564100e289\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/PropertyShapePicker.js\":\"f4a3733b188039ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/action.js\":\"568bdd5779d477a2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/index.js\":\"4ebd6bd1e736e27e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/FindReplaceDialog.js\":\"d9a23a88e4c226d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/HeaderItem.js\":\"2da177da2e1244c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/dataExtension.js\":\"d5ded40134b02b6b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/index.js\":\"4810c16343ea0734\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/search.js\":\"0b382a42b377f538\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/toggleStore.js\":\"745349303008a9f1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/LocationPropertyEditor.js\":\"9e6697544c4fdcae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/MapView.js\":\"f9f00f57d7d2b348\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/blockTypes.js\":\"4ef009add99ee805\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/codeMirrorExtensions.js\":\"f095f8ff1e68045f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/createOrFindPlace.js\":\"f0f019e05d2ea733\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/currentLocation.js\":\"af083b48db1e1b5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/dataExtension.js\":\"491e065cca28828d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/geoContentDecorator.js\":\"419f3cd56e1afd9d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/googlePlacesClient.js\":\"6d04f2579bd94145\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/index.js\":\"caddc9662a4eedaf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/locationsPage.js\":\"5799f57a99f39436\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/mapViewport.js\":\"f225d4302739ab83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/pickCurrentLocation.js\":\"05472e128c4543fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeAutocomplete.js\":\"8c0935f3f255aa92\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeNameCollision.js\":\"fbae83c366824f8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/properties.js\":\"09c712414ef2b1dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/propertyEditorOverrides.js\":\"dfa4ff0620b8c672\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/query.js\":\"b321c3545963d951\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/usePlaceSearch.js\":\"8bacae75df575f10\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"cb3cd65cc24360a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"5186cdc6927c0481\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"b1ca6c1ba241e4e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/config.js\":\"46b5b6552bab6211\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/dataExtension.js\":\"13c0f2479b7294fd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/facet.js\":\"0af07e065cdc3ef5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/grouping.js\":\"787c4ed2e1e8f183\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/index.js\":\"459713bf224cc75a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"666d14f009e9a545\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/query.js\":\"a3f11bb23ed36f4f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/resolveConfig.js\":\"9796e9d81693251d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"cbfd7137ee080b83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"14228de2dcc4963b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlDocumentContent.js\":\"4ea1fa2bf9ba9673\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlFrame.js\":\"a3eb18b8bf431618\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/actions.js\":\"99a52c5a8b4f9273\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/blockType.js\":\"0250118345350f35\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/confirmRunScripts.js\":\"12146682410f590c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/dataExtension.js\":\"4ca2722f950f3fca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameAnnotations.js\":\"19eb06abd4fba27e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameDocument.js\":\"44ffb24cb4b84725\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameTheme.js\":\"35e432c25005a80a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/index.js\":\"b6cf44402734855b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/scriptConsent.js\":\"2e53c00e895f34d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/sourceMap.js\":\"5b2d77e23e725f5e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/useDocumentScripts.js\":\"0b319708bc6a70b7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/index.js\":\"475761af6b3e3f29\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/record.js\":\"edaadc303bc2f794\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/recordStore.js\":\"663e08ae8b40a885\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/responsiveness.js\":\"1980d0859143fcab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/schedule.js\":\"d4f27992b2f12c16\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/sessionContext.js\":\"f066db92c7be96e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"aaae297be155f58d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"285ccae7b0ed3e9b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/actions.js\":\"340ca6bad3889b6d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/config.js\":\"3a1300e60a4ae58e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/dataExtension.js\":\"3e14ce9e835f900e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/effect.js\":\"ffd578208c84aaa2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/index.js\":\"0c1dfade0500e33f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/keyCapture.js\":\"53867d0e1f9f2998\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/overrideStore.js\":\"de9bbdcd64f96fc0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"2e3289665e912981\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/HeaderItem.js\":\"ca6473bf2b7f63cb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/LeftSidebar.js\":\"f897dd1785266c81\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/actions.js\":\"0fec22eedeb170c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/facet.js\":\"6b76397928e654fa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/index.js\":\"2409142eb5536289\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/shortcuts.js\":\"389ab4e0dc46cb09\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/toggleStore.js\":\"e12872a3e7319311\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/MergePicker.js\":\"a48f00e3ce689960\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/index.js\":\"231c6c3c688e4588\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/mergeAction.js\":\"e7cdaf9d5c38e414\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/strategy.js\":\"2e901508ca933a94\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/Button.js\":\"cc8eed6d41a98096\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"69c34d802ff3c139\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/defaultItems.js\":\"96dd66f0e5cc32b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/facet.js\":\"d0777fdf3a969400\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/index.js\":\"64cb9f8204f91b49\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"703dc1e564cfbc89\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/actions.js\":\"1dfb3c723103d82f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"b4869ea530f7112c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0eaa931a7a9daa8e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/index.js\":\"d2e835c50cc76eb5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d09c7c646df28dbe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/blockSubtreeMembership.js\":\"a18f26bf6a0ccd32\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/contextMenuItem.js\":\"5f2119a9c9d640cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/index.js\":\"3dfa68c99f92ba84\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveAction.js\":\"6678a1f7995216d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveBlocks.js\":\"1da22db21ec2d5eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/selectionAfterMove.js\":\"405c57c139906af3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/TutorialBanner.js\":\"6f29c19dd6d33baf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/action.js\":\"fc30d70d18125c86\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/bannerDismissal.js\":\"375c634c759cbd79\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/documents/cheatSheet.js\":\"6d8af17a1ab74114\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/index.js\":\"f87859f79eed20ac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/keys.js\":\"d3c4599d008501d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/landing.js\":\"4d1c3f55c0d58a17\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/outline.js\":\"a341791007049bf3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/seed.js\":\"fbb079249190ea19\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/PerfTrendDialog.js\":\"fbdbf21a9c13c930\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/analyze.js\":\"8fa5d63eeceff95e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/diagnosticsSource.js\":\"4017ef8a884fe1d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/index.js\":\"b88be7293e1ea11a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/load.js\":\"678cb9119229cadf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/monitorRun.js\":\"ebe811fe13d5ac5e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/schedule.js\":\"3b1fcaa0e5096f16\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/series.js\":\"d3fe6433d4f5ab51\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/store.js\":\"84d8ad673f1b2051\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/trendAction.js\":\"c2f77db31f857e2c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/verdict.js\":\"25bdff70f7c341e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/clickToEditAction.js\":\"c67899f95f5a0555\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/index.js\":\"3bbd74c770309926\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/interactions.js\":\"b035bd409736ac49\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"b9c588197d84201d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGate.js\":\"430aed5dd3f34318\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGateDialog.js\":\"cdbe7d92e2e893b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/action.js\":\"06cabb4aa468747d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/index.js\":\"b3474c6486960c25\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/localRunMessage.js\":\"84dfc20fbd8f962a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/plugin.js\":\"1501e45813c5b1bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/progressReport.js\":\"a4768c6ad6cb2aca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/sweepProgress.js\":\"734a39da22a92b80\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/FieldRowRenderer.js\":\"5d409ba487189e26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/ValueRowRenderer.js\":\"796c64a0d659e620\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/actions.js\":\"369960fbe6a5d755\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/autocomplete.js\":\"5aa836e5a0dfa2bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/fieldRow.js\":\"9787b4231461c0ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/index.js\":\"48bf92822b6fabd7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/referenceWarning.js\":\"eaf807bd9d4f05fa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueAutocomplete.js\":\"97aeae1e50d1eba1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueSchema.js\":\"5e597a328e1f6199\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/HeaderItem.js\":\"ba507ca5ffb9e421\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/QuickFind.js\":\"31ec30ccd1f84ec1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/index.js\":\"dda9ee1f145aa9a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/recents.js\":\"8a3524e25f777092\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/resultItems.js\":\"da464ca0897c3620\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/selection.js\":\"7103227475a5b074\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/toggleStore.js\":\"5de0f3bf897386eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/HeaderItem.js\":\"34f83e305631ed61\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/RecentsPageBlockRenderer.js\":\"74f1973b03e36a7c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/grouping.js\":\"475b2ca3a3eb7af2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/index.js\":\"cbd358287ab7e767\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/target.js\":\"ec4df152145543b3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/codeMirrorExtensions.js\":\"6137041d04ae688e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/contentPrefill.js\":\"1659a14e9e7aef7b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/dataExtension.js\":\"70ca46f467fd889b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/index.js\":\"d93fa7a6908eed22\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"576723d81d3f4f8d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/invalidation.js\":\"38edf93480541e48\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/localSchema.js\":\"8e3c2d5ee37b0213\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/index.js\":\"07887157a94fd8f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"41484b9aa5dad811\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/index.js\":\"9523db082b5ed541\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/referenceNode.js\":\"cfa54641bd5deb40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/remark-reference-occurrences.js\":\"2f18f38b03724e5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"5f2d71671305f687\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/index.js\":\"5e8555225b655704\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"d0c0a36463542e7b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"5b9fc33c0b717842\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/mergeRetargetProcessor.js\":\"1d0eeebdef7b8e0d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/parseFence.js\":\"74c2834c3ab8c5bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceParser.js\":\"9ba3202152e0de2c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceProjection.js\":\"111d54758ea5636a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referencesProcessor.js\":\"4cb28c883d366449\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/renameProcessor.js\":\"3130c3567e8f89fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/spanReplacement.js\":\"665427b182564b05\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/htmlToOutline.js\":\"9768ed3116abee40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/index.js\":\"79c53aa07869749a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/normalizeClipboardDom.js\":\"86e8eda64bdc07b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/pasteDecision.js\":\"e7ad52ca10b06f37\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/action.js\":\"7bdab7ee724bf969\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/blockIds.js\":\"c8c0d1e2d546d5ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/content.js\":\"89a38ca95dc42f12\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/effect.js\":\"9a950847189bcaaf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/ids.js\":\"e54966584f838798\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/import.js\":\"3b8e78ff01f7e33c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/index.js\":\"b8ec93272e7afad1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plan.js\":\"bbc0583da970ebd0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plugin.js\":\"6fd4d9703db4f87e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/promotion.js\":\"5ad89b985fe9d0f5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/properties.js\":\"57498c149dda08cb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/references.js\":\"4a6bd405a7259641\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/report.js\":\"b03c3822b0526135\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/roamMemo.js\":\"f0af08b6f3da526e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/runtime.js\":\"61c57edacf6afb34\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/schemaReconciliation.js\":\"c8ad7d63164887a7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/srsMarkers.js\":\"7a831f53311118cc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/todo.js\":\"70283e3af6202344\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/typeCandidates.js\":\"c6f030e1c0a75534\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/types.js\":\"2c43015812520890\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/index.js\":\"12b5e034a7e76650\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/store.js\":\"bb7eaa90bbf29609\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/HeaderItem.js\":\"2ccf16d277cd0e4c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"4979af1abf142614\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/index.js\":\"14b70836d7bd750c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/model.js\":\"b215b508bedbf504\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/toggleStore.js\":\"770e4b7a551cd29c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/useKeyInspector.js\":\"5a08de1241fbf63f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"9ed61f99a56cbe7a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/ShellDecorator.js\":\"8d9acba5725a96f1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/actions.js\":\"98e441a4de19fb70\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/exclusionsFacet.js\":\"d53585660f053ff0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/index.js\":\"60461577d827802d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/shell.js\":\"0da1a3b0f47dd4b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/surface.js\":\"2f6ce53512817cfa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/walker.js\":\"1ea7a4e216a97080\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3d6f9eae7addfbff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/dataExtension.js\":\"f9ebf6d3c2c7317b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/index.js\":\"53ef5c5ff0b29174\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/indicator.js\":\"af4a3123981d2828\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/moveSrsState.js\":\"86e79b45554b0527\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"1aa8408a0d309cc1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/scheduler.js\":\"f66652659fa6f917\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/schema.js\":\"f2af220d2339c380\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"876a7415bd528c6c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsClipboard.js\":\"148c5d79697386ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c794ff7fdd71a969\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a2b36a083db6634e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DeckPicker.js\":\"c67df543e6b3c900\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewControls.js\":\"03efa0336f231dbb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewDeckRenderer.js\":\"a0518cf1bc8f75a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewSession.js\":\"8aa9388714941c6d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/actions.js\":\"12869904ca3ae55a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/archive.js\":\"4d455e60825bdaa7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dataExtension.js\":\"bf149965e9293173\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/deck.js\":\"aa91b7347052d906\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dueQuery.js\":\"9640b0ecd7213380\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/gradeDecision.js\":\"5ed47c982a7171de\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/index.js\":\"d9a09a577d950593\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/keyHints.js\":\"1ee99ae7eb9e1467\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewCardLayout.js\":\"d6b9002bafffed62\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewProgress.js\":\"d290d42832428e45\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/schema.js\":\"5c6c71546f4176cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/useDueCards.js\":\"8ee380c4706f2322\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/index.js\":\"a8b5216d508081ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/record.js\":\"5825e1093cfa3816\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/index.js\":\"222721ee47563f64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/persistenceStatus.js\":\"d940f3cd87631d1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/requestAction.js\":\"6f0596b9b8fefb5b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/TypeChipsDecorator.js\":\"fb1e79ece50631c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/codeMirrorExtensions.js\":\"363459dd7caedb1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/index.js\":\"11359cb3f04c6708\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/typeAutocomplete.js\":\"52321fa14800bb03\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"39025cff1a7dadf6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/actions.js\":\"0ced40a9913c77a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/anchor.js\":\"a5a14779cca904a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/events.js\":\"5382886818372c8b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/gestureActions.js\":\"0af25b9cc937a699\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/index.js\":\"c288cb2cb5220802\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"5790fc637f7116cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/collect.js\":\"0a078ac895fc35ea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/index.js\":\"30516d3b95057b23\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/record.js\":\"5115cd1851876ff0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/RejectionDialog.js\":\"bb764f98f92ee311\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/SystemStatusHeaderItem.js\":\"e76ee75240d87334\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/index.js\":\"3840934c4d5e073b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/model.js\":\"e598bd63756e2d48\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/queueCounts.js\":\"b48b15f261afb44a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rejectedHelpers.js\":\"60b2ba2c21e276a8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rematerializeAction.js\":\"952d65a0d521f7a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/useHysteresis.js\":\"1b3659cb3186ee66\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/ColumnHeaders.js\":\"5b748152088c49f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/QueryUi.js\":\"57f5c27eca55cc1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/TableLayout.js\":\"455f329d8668ecb1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/actions.js\":\"2bf7732a75c1ee53\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/cellEdits.js\":\"0a25b2ea3c46a3dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/childrenViews.js\":\"edc5601eec599502\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/columns.js\":\"412f3d0667160313\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/controller.js\":\"e920121ae86933a8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/convert.js\":\"381d59c3bf63bff7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/dataExtension.js\":\"b173b6debff3b8cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/index.js\":\"ef24cf7eaf5bef36\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/keys.js\":\"144e3c8c6973b1a2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/model.js\":\"059ece6d049e512e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/QueryText.js\":\"bc0c159d02ef2e61\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/backfill.js\":\"1de22899e381a945\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/completion.js\":\"bc3143779386ffc4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/format.js\":\"5ca795a8be06bfde\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/parse.js\":\"5c1acbbca46e7e31\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/queryValue.js\":\"c3b55e18ad96685e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/registrations.js\":\"c5c9cef0dd72cb4a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/source.js\":\"d9d473fd1f40d3f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/registry.js\":\"e0af84344a7ce450\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowGutter.js\":\"9b7a2dec6c5f4953\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowVerbs.js\":\"8f67a866923d0abd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/schema.js\":\"b601495720079179\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/sort.js\":\"70a54ff2c6295c90\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/effect.js\":\"182285ab09ce66fa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/index.js\":\"7977495206b03165\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/theme.js\":\"b0799e83a621dc6e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/actions.js\":\"22d42a2f780ff1a8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/dataExtension.js\":\"9535031f946fed30\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/index.js\":\"cbbb3c46c80fd111\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/schema.js\":\"20a905f67bcb99dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/TouchSelectionLayer.js\":\"87d11cdfbf59d2fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/actions.js\":\"c29d19ab0dc883d6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/defaultItems.js\":\"70e034b560ac1349\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/facet.js\":\"3ceb77d8c0640f13\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/holdRecognizer.js\":\"5cd42bc47168c970\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/index.js\":\"3ed61aba9839759d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/UpdateIndicator.js\":\"90c8016144e26776\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/index.js\":\"190ddca2724ecdcf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/loadTimes.js\":\"a1d8c4c2c23faad2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoNotesRenderer.js\":\"cc5840671d829dae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoPlayerRenderer.js\":\"f61997bfde4fcddf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoTimeStamp.js\":\"bd4bb8c731d53efb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/actions.js\":\"6d8d8ad03d975edf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/index.js\":\"d4ca268d24669cc9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/markdown.js\":\"db2be5d31757bb09\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/notes.js\":\"432dfa5f4e31969a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/registry.js\":\"a8a25da2dcb95b36\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/remark-timestamps.js\":\"c8040406b3c0d93a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/view.js\":\"b7c59a1749a4af60\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/LinkHints.js\":\"a3d0abe1d6a35dfd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/index.js\":\"72b881a3d23515a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/model.js\":\"64ada3316e27f462\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/settings.js\":\"337ea528e74722b6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/actions.js\":\"95ff27d143961c8c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/index.js\":\"4bbb813d6a1b5b7b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/interactions.js\":\"c25cb7645a69fbd9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/workspace-header/index.js\":\"2a6b602dd6e1bbe7\",\"/knowledge-medium/pr-preview/pr-507/src/registerServiceWorker.js\":\"723d77a682602ed1\",\"/knowledge-medium/pr-preview/pr-507/src/requestPersistentStorage.js\":\"d38e5b8c67fb6e37\",\"/knowledge-medium/pr-preview/pr-507/src/services/authRequestDeadline.js\":\"91fca6e2f8b0ae4a\",\"/knowledge-medium/pr-preview/pr-507/src/services/authStorage.js\":\"eb0b7a0eebee0160\",\"/knowledge-medium/pr-preview/pr-507/src/services/powersync.js\":\"93090083f73a892e\",\"/knowledge-medium/pr-preview/pr-507/src/services/supabase.js\":\"6a26165023ae9a4e\",\"/knowledge-medium/pr-preview/pr-507/src/services/uploadErrorClassifier.js\":\"517e7be89e5d091c\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/ActiveContexts.js\":\"e8a165312d15024f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/HotkeyReconciler.js\":\"105e157af088a5e0\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/WipeLocalDataDialog.js\":\"8e5efb7140aa1f84\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionDispatch.js\":\"63a552ce9e9d0724\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionKeyHints.js\":\"22b40dd3af575bed\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionRefItems.js\":\"8a238b8b7cedfd35\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/applyKeybindingOverrides.js\":\"c2bd8e39538cb0c6\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockActions.js\":\"9f60e794c247417d\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockMergeGesture.js\":\"83dcf9e6ca13aa57\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/canonicalizeChord.js\":\"5b3baedb2aad0b29\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultContexts.js\":\"4222b4db3430b76e\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultShortcuts.js\":\"85575d8bfdda9993\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/effectiveActions.js\":\"ddb71e5b34bda13a\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/formatChord.js\":\"1e6dad618a4d2039\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureAction.js\":\"0c7199121a3414d9\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureBinding.js\":\"f133d6e1b63fd6d5\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/holdRegistry.js\":\"ef39eada22894f4d\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingConflicts.js\":\"4b3bf306295aa2a9\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingOverrides.js\":\"456e2b90d7e50268\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/pointerAction.js\":\"5ef03c6f6a4326c8\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/resolve.js\":\"162938d0ab8fb8f9\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/runAction.js\":\"6e550fe2f0ed6e18\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/sequenceMatcher.js\":\"56ad6a221b4b2173\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/types.js\":\"945d38ef7f273837\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionContext.js\":\"cedb4da972fb6e57\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionDiscovery.js\":\"d0653540a0626b8f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/utils.js\":\"b30334d1847f9bd7\",\"/knowledge-medium/pr-preview/pr-507/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-507/src/sw/bootStore.js\":\"62dd8e56cdd496a6\",\"/knowledge-medium/pr-preview/pr-507/src/sw/previewDatabases.js\":\"c32a9d86428956d2\",\"/knowledge-medium/pr-preview/pr-507/src/sync/byteTransform.js\":\"569091ed47928b00\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/attachmentCleaner.js\":\"2e17014c324f16b8\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/attachmentParts.js\":\"c356417b3eac9577\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleParts.js\":\"1f81dcee7ec1af97\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleRecord.js\":\"9d6d54af82795f1e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/manifest.js\":\"50a3133e959898e8\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/takeBundle.js\":\"845d38569db23cb3\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/verifyBundle.js\":\"09e8f1a58d1b9e51\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/cleaningStage.js\":\"29ae24b6a14a0651\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionKey.js\":\"0066fc976e125583\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionServer.js\":\"a31483cf578d51ee\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flip.js\":\"6ae92f0088bd50e0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flipAttempts.js\":\"c1f572d6672c3506\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/pages.js\":\"39c2223396afec0c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/preflight.js\":\"c3d5575a3d3b1594\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/reseal.js\":\"800acb3d0b51beaf\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runConversion.js\":\"c60df2b10d5ce411\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runLock.js\":\"df88273f38253996\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealing.js\":\"696c6e4a5718667e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealingStage.js\":\"7216075a467537d8\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/stage.js\":\"8093559bef657af3\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/verifyReseal.js\":\"7dbb18dbabad3a4e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aad.js\":\"741bc83f3573dca4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aead.js\":\"0e919035e018b07e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base32.js\":\"c6d48d75f476a30b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base64url.js\":\"7ac7b0218c140dad\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/binaryEnvelope.js\":\"32543279b279b42d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/byteAead.js\":\"79a5da50b572d08b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/canary.js\":\"555b8fea70d2c8c4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentHash.js\":\"a48ab825d3153794\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentKey.js\":\"ece63dab61754599\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/derivedIdNamespace.js\":\"3548c1d0227daa49\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/envelope.js\":\"ff3bb2618e7a6b2d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/hex.js\":\"e81a4e9204cf0164\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/sha256Hex.js\":\"9daff82f922441a1\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/workspaceKey.js\":\"f294d7bc55dc614b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/conversionState.js\":\"44f160090b62b343\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0ba86d9817466aa5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/pastedKey.js\":\"f0635b2778810a91\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"5de1369b7ed7ea5a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/upgradeWorkspacePin.js\":\"588b3124102b0b91\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/keyStore.js\":\"f2c795025ca9c26f\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/mintWorkspaceKey.js\":\"80ea521541b0a80b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/modePin.js\":\"5450053236f6ae92\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/openWorkspaceKeys.js\":\"ba6f9cab68178c39\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolveWorkspaceEntry.js\":\"cc27667045d13fff\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolver.js\":\"bdad769f22fc1441\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/workspaceAccess.js\":\"d85f3cfbd5789de5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/transform.js\":\"ebe6161f7c7db604\",\"/knowledge-medium/pr-preview/pr-507/src/themeBootDefaults.js\":\"edfda160fc6576ce\",\"/knowledge-medium/pr-preview/pr-507/src/types.js\":\"db82c5a7e62ce1e9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/ClientLocalSettings.js\":\"24d50f350916773c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/abortableSleep.js\":\"da74c6de9c060632\",\"/knowledge-medium/pr-preview/pr-507/src/utils/array.js\":\"b9ee220c63a692df\",\"/knowledge-medium/pr-preview/pr-507/src/utils/backlinkAutocomplete.js\":\"105238c5277c3c40\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockCrumbs.js\":\"41a6b3db90e566a7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockrefAutocomplete.js\":\"d3dcba2ff57f5571\",\"/knowledge-medium/pr-preview/pr-507/src/utils/cadencedIdleJob.js\":\"e86aa931c903cea4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/callbackSet.js\":\"03b7cf0f70fea3b0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/clientId.js\":\"055df767dcc7377e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirror.js\":\"69fada7d54a72273\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirrorCompletion.js\":\"df49efa82b9aa4d5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/copy.js\":\"21f53270590a0fa4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/crc32.js\":\"ff412067c00d2d7d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dailyPage.js\":\"1368a4941b8d8dd2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensics.js\":\"6c644f8b4da4cdff\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensicsHooks.js\":\"caa15f0c3d96162f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/deleteBlockThroughUi.js\":\"d24945d5b9931c60\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dialogs.js\":\"2ec6cd66713869da\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dom.js\":\"17aec0d82a4fc450\",\"/knowledge-medium/pr-preview/pr-507/src/utils/downloadBlob.js\":\"0a07fc53a261aabc\",\"/knowledge-medium/pr-preview/pr-507/src/utils/drawnWalk.js\":\"b9eae666689fc2e0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/exportSqliteDb.js\":\"b806c358e14da1ea\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fileSystemAccess.js\":\"d7cddd94cfe9292f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/flipSlide.js\":\"ee13c007963e481a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fnv1a.js\":\"184d445d961b7250\",\"/knowledge-medium/pr-preview/pr-507/src/utils/formatBytes.js\":\"936d15139903b626\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fuzzyRank.js\":\"df2b0f88484bfe48\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idbKeyedStore.js\":\"55546189ebf3ed6b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idleCallbackPolyfill.js\":\"dede9d0e2a482419\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardAwareScroll.js\":\"9879a81973dc3081\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardViewport.js\":\"2a5f11ba28cc0dca\",\"/knowledge-medium/pr-preview/pr-507/src/utils/lastWorkspace.js\":\"eb0d8c8e3e3f1acd\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutColumns.js\":\"4d92e0252dd2ea72\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionDom.js\":\"116011bbad251176\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionId.js\":\"8bc7b3705aadb0b3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkClickGestures.js\":\"63af21a5a0626dfc\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkTargetAutocomplete.js\":\"f1b15b59453dae64\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbCorruption.js\":\"b17d30bb6f9a865f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbRecovery.js\":\"dd7d5f265327a888\",\"/knowledge-medium/pr-preview/pr-507/src/utils/markdownParser.js\":\"b9377a8e9d83d6ca\",\"/knowledge-medium/pr-preview/pr-507/src/utils/memoize.js\":\"e883731322caf030\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameFieldCommit.js\":\"6c85c509c156fcc9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameList.js\":\"09455388ad51deb7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/navigation.js\":\"f769a2c253776ed8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/omnilinerNamespace.js\":\"21f4297818a810c1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/opfsPageScan.js\":\"77ab4fb23d0d3dd7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelClearance.js\":\"e7610ee3efdebbf9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelHistory.js\":\"d16665f485042a45\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLanes.js\":\"b1dfdaa5adc941ac\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLayoutProjection.js\":\"ad2f70952d25d888\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelScrollAnchor.js\":\"798daec928e53089\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelUrlFlags.js\":\"7a9cfd979ec1d711\",\"/knowledge-medium/pr-preview/pr-507/src/utils/platform.js\":\"d81a177b23936faa\",\"/knowledge-medium/pr-preview/pr-507/src/utils/pluralize.js\":\"63b09e4371e9c1e2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyCreation.js\":\"7ef14d7d02ebd764\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyNavigation.js\":\"22903938144668a7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyValueContext.js\":\"059c70a2adccd528\",\"/knowledge-medium/pr-preview/pr-507/src/utils/react.js\":\"362f6287877cf4af\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeDate.js\":\"cc40b846b1ad5ff9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeTime.js\":\"2c528ee35d8880fc\",\"/knowledge-medium/pr-preview/pr-507/src/utils/renderScope.js\":\"50c21bc939ebe964\",\"/knowledge-medium/pr-preview/pr-507/src/utils/resolvedThenable.js\":\"a22bc7526032b155\",\"/knowledge-medium/pr-preview/pr-507/src/utils/routing.js\":\"ab0497ba87f6bd20\",\"/knowledge-medium/pr-preview/pr-507/src/utils/safeMode.js\":\"8ab92699b47999a4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/scheduleIdle.js\":\"75763053885afc04\",\"/knowledge-medium/pr-preview/pr-507/src/utils/screenWakeLock.js\":\"4166137990f39eb3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/selection.js\":\"9d7a190b5ab9d1de\",\"/knowledge-medium/pr-preview/pr-507/src/utils/softKeyboardGrab.js\":\"749c96368b172a15\",\"/knowledge-medium/pr-preview/pr-507/src/utils/startupTimeline.js\":\"cc9eefb4217e22b6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/state.js\":\"4f735db73bcbec9d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/string.js\":\"95ab21338386df95\",\"/knowledge-medium/pr-preview/pr-507/src/utils/surfaceZoom.js\":\"d38082cbdefe94de\",\"/knowledge-medium/pr-preview/pr-507/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-507/src/utils/time.js\":\"f1979beb9eace585\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toast.js\":\"a30663f5fbeb8e00\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toggleStore.js\":\"5bf39dddd3966358\",\"/knowledge-medium/pr-preview/pr-507/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/untilStopped.js\":\"38cbed6ac4babebc\",\"/knowledge-medium/pr-preview/pr-507/src/utils/userActivity.js\":\"88d98d7a3abaf0ea\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewTransition.js\":\"3631179294e46586\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewport.js\":\"3bbca93a8a0811d9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/webLock.js\":\"d54d8dd923670659\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceRecovery.js\":\"b1801dce43b3cd4e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceSnapshotStore.js\":\"dec20c781e772c71\",\"/knowledge-medium/pr-preview/pr-507/src/utils/zipArchive.js\":\"30c7722a6918e06d\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-compiler-runtime.js\":\"9d9984ffd8008962\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-client.js\":\"f7d3e3347dff47e4\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server-edge.js\":\"c0aea6d735d4504e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server.js\":\"4fe6b652ef45b07c\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static-edge.js\":\"a201d1c21fa6bc30\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static.js\":\"2a054e04e1a72226\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-test-utils.js\":\"e67df191ac4e5002\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom.js\":\"9f78c31471109a7c\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-runtime.js\":\"ef8d11135175b58e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react.js\":\"e4c39c64b413bba2\",\"/knowledge-medium/pr-preview/pr-507/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

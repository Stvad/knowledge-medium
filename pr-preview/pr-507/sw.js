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
		buildId: "da1be6b9df4d-24f0112b",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/\":\"6ee6c318cf0be23e\",\"/knowledge-medium/pr-preview/pr-507/index.html\":\"6ee6c318cf0be23e\",\"/knowledge-medium/pr-preview/pr-507/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-507/assets/FacadeVFS-HlBkoPE1.js\":\"abb1fc60e8d0bf15\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSCoopSyncVFS-BTxNXBoo.js\":\"41a5fdeac495a17f\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSWriteAheadVFS-CiVRkXPy.js\":\"e30249401df66dab\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-3vra9t17.js\":\"740d30edb5d23e9d\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-BF_A8o3p.js\":\"eb53fe0dd39816f5\",\"/knowledge-medium/pr-preview/pr-507/assets/worker-D2wkgaAM.js\":\"e9357fa44c821009\",\"/knowledge-medium/pr-preview/pr-507/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/pr-preview/pr-507/chunks/app-B8eS81VV.js\":\"dc3cd7d46a4b1994\",\"/knowledge-medium/pr-preview/pr-507/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/pr-preview/pr-507/index.js\":\"31bbb041f01133a9\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-507/assets/AccessHandlePoolVFS-v-tOVLKz.js\":\"1408a28d40bf4678\",\"/knowledge-medium/pr-preview/pr-507/assets/IDBBatchAtomicVFS-B8J4oErg.js\":\"30e4e14c34f3cb63\",\"/knowledge-medium/pr-preview/pr-507/assets/MemoryVFS-DCZHqwuS.js\":\"03ed463a3841b6e7\",\"/knowledge-medium/pr-preview/pr-507/assets/SimpleOpfsFileSystem-B8BMz0-w.js\":\"e3d14b9ebf53aa14\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-IePrUDTr.js\":\"49289f3ec1984af1\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-Bc57w5F3.js\":\"3270a120332d0595\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/pr-preview/pr-507/chunks/AccessHandlePoolVFS-OK-RFjeA.js\":\"401c1ec65c56fd96\",\"/knowledge-medium/pr-preview/pr-507/chunks/FacadeVFS-tXQjgWdK.js\":\"5c636eb2e4b1e1f6\",\"/knowledge-medium/pr-preview/pr-507/chunks/IDBBatchAtomicVFS-DfxDfA3Y.js\":\"e95566875e021bef\",\"/knowledge-medium/pr-preview/pr-507/chunks/MemoryVFS-COKFtGbi.js\":\"9c4459f4a18f57d9\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSCoopSyncVFS-R2AXc9vQ.js\":\"1aa1137981472fca\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSWriteAheadVFS-pVVMqcLP.js\":\"617ac37c76e897d2\",\"/knowledge-medium/pr-preview/pr-507/chunks/Preview-BsPA6Pp1.js\":\"11bdafbddc9c3c90\",\"/knowledge-medium/pr-preview/pr-507/chunks/SimpleOpfsFileSystem-Dq_idDv2.js\":\"cee26ae980012614\",\"/knowledge-medium/pr-preview/pr-507/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/pr-preview/pr-507/chunks/card-ByX59Z-u.js\":\"75fd567fe3832f45\",\"/knowledge-medium/pr-preview/pr-507/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-BlLGivB5.js\":\"23ea4d8f01f5fe51\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/pr-preview/pr-507/chunks/freezeExtensionImports-CqnwUG1F.js\":\"fa1660b75a23601c\",\"/knowledge-medium/pr-preview/pr-507/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/pr-preview/pr-507/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-BJGWO551.js\":\"2b416d0d58700909\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-async-eqGwUt44.js\":\"29e1dded544d723e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BFsolOes.js\":\"a5dc8432af6dfab7\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BvokPffL.js\":\"355c29978cfd36c9\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BxjPhp_n.js\":\"3f86d58ad550985f\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CDev76dn.js\":\"3b3b71512dd5a588\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CRsBtFtr.js\":\"760a08ec595def80\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CYkf7kfF.js\":\"a25f9ce1fc961adf\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-F7cs1XDY.js\":\"37c27dd7b57e5fc6\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server-legacy.browser.production--D7SO2P1.js\":\"f0f68a14cbaabb8c\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.browser.production-wOr0-dnA.js\":\"8a9f1651d9de8638\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.edge.production-CsZDy6TH.js\":\"334998192265620a\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-rOXrlbrO.js\":\"a2339820b30e552c\",\"/knowledge-medium/pr-preview/pr-507/chunks/server.browser-VDiT9NEt.js\":\"8a63d3b90575d901\",\"/knowledge-medium/pr-preview/pr-507/chunks/textarea-CFZdnRbZ.js\":\"4aca6a5695c1a201\",\"/knowledge-medium/pr-preview/pr-507/chunks/ui-ul6WnQ9o.js\":\"583452270e98fbee\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-CsXRlXYY.js\":\"8c5b5244a7062778\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-async-Djy41Vm5.js\":\"943e86c20abb023e\",\"/knowledge-medium/pr-preview/pr-507/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/pr-preview/pr-507/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/src/App.js\":\"bb20c4c726dd13f0\",\"/knowledge-medium/pr-preview/pr-507/src/appUpdate.js\":\"27b4372e27a4d423\",\"/knowledge-medium/pr-preview/pr-507/src/appVersion.js\":\"fcbee34d26a71a78\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/initialLayout.js\":\"eb614a4a910fae07\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/openWorkspaceData.js\":\"dfabad9012ac49c7\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/resolveWorkspace.js\":\"b241bd42462b2df2\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/workspaceBootstrap.js\":\"428a04badc09d49e\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockComponent.js\":\"d04a9e09b3a26a30\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockCrumbs.js\":\"3569f0a8028a3c20\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockEditor.js\":\"3995f07e7b2bb24a\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockLoadingPlaceholder.js\":\"6ccb047f0f971efb\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockProperties.js\":\"ea4b6b35abb6afc0\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockSearchPicker.js\":\"ce07d0afc9187c96\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConfirmBulkDeleteDialog.js\":\"067e9f6a5421a19b\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConsentDialog.js\":\"18647395e71af2e2\",\"/knowledge-medium/pr-preview/pr-507/src/components/DividerHandle.js\":\"f9147e85b7f9e4cb\",\"/knowledge-medium/pr-preview/pr-507/src/components/DraftEditor.js\":\"7b1b18c3fb252b54\",\"/knowledge-medium/pr-preview/pr-507/src/components/GutterPill.js\":\"ce5beb08525d88c9\",\"/knowledge-medium/pr-preview/pr-507/src/components/Header.js\":\"fb4b5812e644f775\",\"/knowledge-medium/pr-preview/pr-507/src/components/LazyBlockComponent.js\":\"b123a63025f12a38\",\"/knowledge-medium/pr-preview/pr-507/src/components/Login.js\":\"a923d2dee4a999ef\",\"/knowledge-medium/pr-preview/pr-507/src/components/SourceReview.js\":\"f4b286af5bb9d696\",\"/knowledge-medium/pr-preview/pr-507/src/components/ZoomableSurface.js\":\"a965cb96c8ee9b83\",\"/knowledge-medium/pr-preview/pr-507/src/components/editModeKeepalive.js\":\"ca0bfab79d35a329\",\"/knowledge-medium/pr-preview/pr-507/src/components/hiddenCharacters.js\":\"f43241bfed70a951\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d24d4666adda3fcc\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"fb0d60afad89c38b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefPropertyEditor.js\":\"4da37095640f8755\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefTargetTypePicker.js\":\"aed76a1cffb26ead\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/SelectPropertyEditor.js\":\"3cee216a5331e03e\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/TypesPropertyEditor.js\":\"110748330be6c415\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/defaults.js\":\"e5f2fcd29a44af31\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/kernelValuePresets.js\":\"5dcf52a01999a3a1\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/selectablePresets.js\":\"15ebfc57acb1fd4a\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/typesPropertyUi.js\":\"7dc87b78e63e029a\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/AddPropertyForm.js\":\"033e05c7184231ef\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyPicker.js\":\"4bc0a199a1626e7f\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyRow.js\":\"fad4cb7e3e71998e\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/Rows.js\":\"d0cd4dd999844c2f\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/actions.js\":\"c2e1e043303b067b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/declarationOnly.js\":\"b7c46c6bf6b00587\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/layout.js\":\"6dd02853e337f76b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/model.js\":\"c0ba5e4acf7f23a6\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapeUi.js\":\"83aab5d35a72245d\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapes.js\":\"c561421be411bfec\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/usePropertyEditingActivation.js\":\"bea5c680270f16cc\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/visibility.js\":\"2344cffdab3fb9dc\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanelSections.js\":\"e20130e156352c3b\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockEmbed.js\":\"ec27561231a1c035\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockLink.js\":\"42eddd3b7344c275\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockRef.js\":\"0f0438902343fd4a\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/CompactReferenceLink.js\":\"e21863683fbd466b\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/ReferenceLink.js\":\"6677b0b2f9cf3af8\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuard.js\":\"6285180b38ec9254\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuardContext.js\":\"e43f04e7ae81697d\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/linkInteraction.js\":\"563e080ac243f31c\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/referenceLayout.js\":\"52c870d482de1a7a\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/useBlockRefAncestors.js\":\"6032a95cdc727e7d\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockGutter.js\":\"2a711b438fa9a86d\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockInfoDialog.js\":\"8b8894c835467022\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockReadText.js\":\"9a5af77cb32cffae\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockTypeBlockRenderer.js\":\"1fe41cb5cdabab62\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BulletHoverCard.js\":\"2f745ee49bedd578\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorContentRenderer.js\":\"3301c9c0a73fc0d8\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f4a56f573a1efe6d\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ColumnResizeHandles.js\":\"bc99245ceb302647\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"75544632ad7bd4a4\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/DefaultBlockRenderer.js\":\"5283f3294f820030\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/LayoutRenderer.js\":\"899bf7bb65865588\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MarkdownContentRenderer.js\":\"61b5d277a28212a5\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MissingDataRenderer.js\":\"d9a1c46d78a93744\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PanelRenderer.js\":\"eb805f835ea04da3\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PropertySchemaBlockRenderer.js\":\"a628adc7472c1d6b\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/TopLevelRenderer.js\":\"3eea375fe99e0af5\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockGutterMode.js\":\"c3c77352a89e63a5\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockTitleText.js\":\"eaede9f1ebf86baf\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/layoutRootContext.js\":\"7633776ad16298cc\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/TypeChip.js\":\"2520dcfc7b9b92e9\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/chipStyle.js\":\"3c78faa89dda3780\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/anchored-floating.js\":\"64f48670448567b1\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/button.js\":\"5e7086188c995059\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/card.js\":\"d70a1f6f3d2cb1e2\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/checkbox.js\":\"1a1991c15edf291c\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/collapsible.js\":\"7199df8bfd9f40cf\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/command.js\":\"98205ec75b3066d3\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/context-menu.js\":\"5c6adaf14e04708c\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dialog.js\":\"a1fcb0f3b315634b\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dropdown-menu.js\":\"6219c52a22a32b0f\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/floating-listbox.js\":\"bc3010ff9931866f\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/index.js\":\"6b829b61b64d3a48\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/input.js\":\"9f5295f18756ffd1\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/kbd.js\":\"7487bde287d14771\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/label.js\":\"c4ce03590f615334\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/textarea.js\":\"cb0262237a302a97\",\"/knowledge-medium/pr-preview/pr-507/src/components/useEditModeYieldKeepalive.js\":\"9583cbc54b67ef6f\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/BootFallback.js\":\"ee57f4bafe04dd22\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/FocusedRowLazyMount.js\":\"805c36b7558cb6e3\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LazyViewportMount.js\":\"339b7136e659303f\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LocalDbCorruptionFallback.js\":\"fb07cee13e9592b2\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/error.js\":\"f0f5ef5df8f612ac\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/lazyMountRegistry.js\":\"bb494f9656cd2230\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/suspense.js\":\"4b6bdd65a16615d2\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/CreateWorkspaceDialog.js\":\"13def9f51abdab3a\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/PendingInvitations.js\":\"078912c57545352e\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/SyncProgress.js\":\"e5faa77cb4031a89\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/UnlockProgress.js\":\"87d8298730a91d71\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceKeyGate.js\":\"8a2cac2fc339aa0d\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSettingsDialog.js\":\"404480f082bc9c64\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSwitcher.js\":\"b68268050267c010\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSyncGate.js\":\"57509214858a5b12\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlow.js\":\"52d903755047900c\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlowHost.js\":\"b0f488574cf9f506\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/EncryptionSection.js\":\"f9d7d13b1bce7741\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/attachmentPrompts.js\":\"3b849015dbc39417\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/bundleFolderPrompts.js\":\"0ef4462523d6e647\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowDeps.js\":\"f2362f5f8163a704\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowStore.js\":\"f7a064607d403430\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/flowUi.js\":\"6e8d40fbb8290f0f\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/useConversionRun.js\":\"fa34c1e52cb07a78\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/keyUi.js\":\"f95c4bee579757a8\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnKeyLoss.js\":\"c00d90018826cea8\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnServerE2ee.js\":\"63c8aa4b89e572df\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/workspaceUnlocked.js\":\"58571a8152446fb1\",\"/knowledge-medium/pr-preview/pr-507/src/context/backgroundSubtree.js\":\"1653eb04e064b04f\",\"/knowledge-medium/pr-preview/pr-507/src/context/block.js\":\"7ddedd1fe04b5d9a\",\"/knowledge-medium/pr-preview/pr-507/src/context/layoutWsContext.js\":\"b2b20772e6624e51\",\"/knowledge-medium/pr-preview/pr-507/src/context/propertyDisplay.js\":\"05ca8404937d6ff0\",\"/knowledge-medium/pr-preview/pr-507/src/context/repo.js\":\"56833b568f66937b\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasClaim.js\":\"324b2c5687da1d73\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasSeatNamespace.js\":\"a1c1c0dd39cdc937\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockData.js\":\"87087c5705fdce4e\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockType.js\":\"573b07689f182e5b\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/changeScope.js\":\"ad4fc0711300ff68\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/codecs.js\":\"29b6bcb943965677\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/derivedData.js\":\"f814c5a7c60db833\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/errors.js\":\"8fa3412867fe80e9\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/events.js\":\"753615e0d9ab2678\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/handle.js\":\"710c1b40364f2d2b\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/index.js\":\"288c368e4f94a6dc\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/mutator.js\":\"0fe14dadd5e5f481\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/processor.js\":\"45087ad76142a74c\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/propertySchema.js\":\"74fc8573015cc305\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/query.js\":\"69ee3b337f014ce0\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/sameTxProcessor.js\":\"50a947efa2fe5567\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/schema.js\":\"710c1b40364f2d2b\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/tx.js\":\"710c1b40364f2d2b\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/typedBlockQuery.js\":\"5caa23292e4c936a\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/user.js\":\"dc96967ea584885c\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresetCore.js\":\"26854903cad4ecad\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresets.js\":\"632ea9960c2e5399\",\"/knowledge-medium/pr-preview/pr-507/src/data/attachmentCleanerIOVerb.js\":\"ba60dc344265324c\",\"/knowledge-medium/pr-preview/pr-507/src/data/block.js\":\"12ae68f23f7ad18a\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockCache.js\":\"30e99ec5a1634deb\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockId.js\":\"1d0bc2454be617fd\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockLiveness.js\":\"4cfa48734db32397\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockMerge.js\":\"864675fa3e5864b7\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockSchema.js\":\"fe050ca73a4daff6\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypeLookup.js\":\"f1d0883f0f853f78\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypes.js\":\"88b9d264912bbcb1\",\"/knowledge-medium/pr-preview/pr-507/src/data/childrenView.js\":\"9f27b363598a5edc\",\"/knowledge-medium/pr-preview/pr-507/src/data/clientContext.js\":\"d2f208cf5595ffd4\",\"/knowledge-medium/pr-preview/pr-507/src/data/dbFileSiblings.js\":\"4d01bae954879bd4\",\"/knowledge-medium/pr-preview/pr-507/src/data/definitionSeeds.js\":\"9953d93ce086f89b\",\"/knowledge-medium/pr-preview/pr-507/src/data/derivedIds.js\":\"35c4b029d62e2b7b\",\"/knowledge-medium/pr-preview/pr-507/src/data/drawnSubtree.js\":\"1da55df37bde258d\",\"/knowledge-medium/pr-preview/pr-507/src/data/facetBridge.js\":\"14d2ddc92b0a78c9\",\"/knowledge-medium/pr-preview/pr-507/src/data/facets.js\":\"9d69c5e7f2708096\",\"/knowledge-medium/pr-preview/pr-507/src/data/globalState.js\":\"5edab690b4e38c2d\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/aliasClaimRederiveProcessor.js\":\"43bbd2f927180385\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/ancestorBatch.js\":\"51025c84a7dd47fe\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/blockTypeTypeifyProcessor.js\":\"5db8b681b38f7472\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/clientSchema.js\":\"d650558eb75272cb\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/commitPipeline.js\":\"e43c7b16b948cec0\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/devAssertions.js\":\"eccdd6485c4189ab\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/firstSync.js\":\"6e36395307e7e019\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/freshInitialLoad.js\":\"a7c64a2e1572ff5e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/graphBackfillClaim.js\":\"e032159a5524edce\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/handleStore.js\":\"dd6f56e55f8df6c1\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/idleMarkerJobs.js\":\"da77c11ad97854cd\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initialDownload.js\":\"d392c83f3b31b381\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initializeClientDatabase.js\":\"9abff1adf36f8524\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/jsonCanonical.js\":\"dbdf0fd6bc6ba616\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelInvalidation.js\":\"7d5744dc17925011\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelProcessors.js\":\"d31e9601e623c3a1\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelQueries.js\":\"ee0bc5dff86c6005\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/mergeTypeMembershipProcessor.js\":\"0afbda8db0995b01\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/normalizeReferencesProcessor.js\":\"329237496bfa9998\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/paneInteractionInvalidation.js\":\"fcb277056ae1bb4d\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/poolInstrumentation.js\":\"799a585f916a01da\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/processorRunner.js\":\"3b1f9992312381ab\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyCellBackfill.js\":\"af3a10df3c5a879f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildMint.js\":\"a846be24d10738ef\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildrenProcessor.js\":\"db0d4d6236c39255\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionChangeProcessor.js\":\"ffe62f4b5361d4b3\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionSynthesis.js\":\"6d3cafbb2ba0434a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyEditRefusal.js\":\"db91d5bfa0c945cc\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyKeyScan.js\":\"14bd22ed05a39a40\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertySchemaResolution.js\":\"1978df16b9bc1bdb\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyValueEdits.js\":\"10dab24d211511da\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/raiseProtocol.js\":\"325220eee156ca12\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readBatch.js\":\"4b6fd567ab84a9bf\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readerCatchUp.js\":\"0ff11d228afe0e63\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/refProjection.js\":\"e60f585fdfd55a4e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetLookups.js\":\"e9c1604c56488dc4\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetProcessor.js\":\"96f6090be83b0cf1\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/replayMerge.js\":\"1efc496d3d0a88f4\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/sqlBinds.js\":\"4006e303a82f0bf3\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9fa9a709064235ac\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/arrivalProcessors.js\":\"85e7084b05d63434\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/invalidate.js\":\"1a4649299c8d9781\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/materialize.js\":\"dd07a87d990687d1\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/observer.js\":\"f52c78eb2e736de2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/reconcile.js\":\"01b798e08ee55639\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/timingMetrics.js\":\"788ffab955d51a64\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/treeQueries.js\":\"04e33c71c18cb08b\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txEngine.js\":\"2be74b06229e5a72\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txSnapshots.js\":\"f0dd4a8533332cea\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/typedBlockQuery.js\":\"72bb305f91d4f62d\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/undoManager.js\":\"1f0e88e9163a5bfd\",\"/knowledge-medium/pr-preview/pr-507/src/data/invalidation.js\":\"a60158fdc9b0258f\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelDataExtension.js\":\"5ce7b9e97ac027ab\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelPage.js\":\"626b052fc01985e3\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelValuePresetCores.js\":\"e9b599d80de01bc1\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbCorruptionSignal.js\":\"30414dc09c6750fd\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbStorage.js\":\"84d278ae66a2bd36\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbVfs.js\":\"8bee7c4c0a147f9d\",\"/knowledge-medium/pr-preview/pr-507/src/data/localSchema.js\":\"d6cfd2361f91d15c\",\"/knowledge-medium/pr-preview/pr-507/src/data/maintenance.js\":\"168a50f6682b837c\",\"/knowledge-medium/pr-preview/pr-507/src/data/mergeProperties.js\":\"65a6b37e843eda84\",\"/knowledge-medium/pr-preview/pr-507/src/data/metricsConsoleHook.js\":\"ef991c83c4f0de98\",\"/knowledge-medium/pr-preview/pr-507/src/data/migrationsPage.js\":\"e9141fa7a559fece\",\"/knowledge-medium/pr-preview/pr-507/src/data/mutators.js\":\"51d17179709ceccd\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKey.js\":\"2c4c6b55bb622f84\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKeyPlacement.js\":\"162f604138045946\",\"/knowledge-medium/pr-preview/pr-507/src/data/outlineSurface.js\":\"771747eb75cd6a5c\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingEditorContent.js\":\"fa5ef51441b0cea8\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingUploadsSql.js\":\"324072102a83a3da\",\"/knowledge-medium/pr-preview/pr-507/src/data/pluginStateExtensions.js\":\"77f0dbcff7dca836\",\"/knowledge-medium/pr-preview/pr-507/src/data/powerSyncLogger.js\":\"1dcb42e60d9b4c15\",\"/knowledge-medium/pr-preview/pr-507/src/data/projectorRuntime.js\":\"15df14b4b123ee38\",\"/knowledge-medium/pr-preview/pr-507/src/data/properties.js\":\"5d18f9293167964e\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertiesPage.js\":\"b3781748beb75783\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyChildren.js\":\"feac5086117bdd77\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionFanout.js\":\"8e33e6dbf474a7c5\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionMetadata.js\":\"fe5ccb99507de60e\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionRegistry.js\":\"7dd0a78080ffbc12\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDisplayMode.js\":\"3d007d0a71b7d53b\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyRowCreation.js\":\"5cb853fabe382b02\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySchemaCreation.js\":\"37e794fda16dd3a6\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySeeds.js\":\"679006c2a171b8d3\",\"/knowledge-medium/pr-preview/pr-507/src/data/recentsPage.js\":\"e522b01fcdb85df8\",\"/knowledge-medium/pr-preview/pr-507/src/data/refTargetComparableProperty.js\":\"f6d3d82c284a120c\",\"/knowledge-medium/pr-preview/pr-507/src/data/referenceBlock.js\":\"472bef1d3245bbda\",\"/knowledge-medium/pr-preview/pr-507/src/data/rejectedUploads.js\":\"26e0b7af63e85007\",\"/knowledge-medium/pr-preview/pr-507/src/data/releasePowerSyncConnection.js\":\"eda855016c6af2e6\",\"/knowledge-medium/pr-preview/pr-507/src/data/repo.js\":\"4da340f8c88027be\",\"/knowledge-medium/pr-preview/pr-507/src/data/repoProvider.js\":\"690824f649a6217c\",\"/knowledge-medium/pr-preview/pr-507/src/data/rowProperty.js\":\"6bbe0fcc1fca4088\",\"/knowledge-medium/pr-preview/pr-507/src/data/searchFilter.js\":\"7ee816c5ffab5a14\",\"/knowledge-medium/pr-preview/pr-507/src/data/seedIdentityLedger.js\":\"9173c46222bcf814\",\"/knowledge-medium/pr-preview/pr-507/src/data/stateBlocks.js\":\"44bac5875cf3d3f1\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralEditPolicy.js\":\"7af7c379e15c1b2b\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralInsert.js\":\"c8b42c855d686eac\",\"/knowledge-medium/pr-preview/pr-507/src/data/subtreeDelete.js\":\"22c195b667f2ff90\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncStreamLock.js\":\"e8aeda0de871deca\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableSqlRecognizer.js\":\"4913bd30eff21299\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableWriteGuard.js\":\"1a3c2e2387011da9\",\"/knowledge-medium/pr-preview/pr-507/src/data/targets.js\":\"27e264e7f3923072\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeColors.js\":\"d3203be3f86da4f2\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionMetadata.js\":\"2d76e2bb289abbc1\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionRegistry.js\":\"af3465eab1a75dfe\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeExtraction.js\":\"86fde00ade0c73ff\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeInitialValues.js\":\"5678686bfeaec280\",\"/knowledge-medium/pr-preview/pr-507/src/data/typePropertyGroups.js\":\"bae2c6e52a3ce7d5\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeSeeds.js\":\"65ab8b31fffcea3d\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeTagger.js\":\"aed811eb04dbdf56\",\"/knowledge-medium/pr-preview/pr-507/src/data/typedRecords.js\":\"5c6f88b2f30a50f7\",\"/knowledge-medium/pr-preview/pr-507/src/data/typesPage.js\":\"336991cec60e60c0\",\"/knowledge-medium/pr-preview/pr-507/src/data/userPrefs.js\":\"47a3c3b645d98b10\",\"/knowledge-medium/pr-preview/pr-507/src/data/userSchemasService.js\":\"ccda9adb3a6f662a\",\"/knowledge-medium/pr-preview/pr-507/src/data/userTypesService.js\":\"5fc24b758fb87ff5\",\"/knowledge-medium/pr-preview/pr-507/src/data/valuePresetRegistry.js\":\"c4eefa2798723a2e\",\"/knowledge-medium/pr-preview/pr-507/src/data/visibleChildren.js\":\"1a7d2ac3b33ee88c\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceConversion.js\":\"be7672bdadc5ae22\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceFirstSync.js\":\"fa2f11f9133b3c4c\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceIdNamespace.js\":\"21cf7043f214502c\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceSchema.js\":\"a237b2ba8e90172a\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaces.js\":\"4013306b3726c252\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadLog.js\":\"7369ddc8cddfaef0\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-507/src/editor/BlockPasteShellDecorator.js\":\"c98cc7b158587f23\",\"/knowledge-medium/pr-preview/pr-507/src/editor/atTrigger.js\":\"fa01bbffe00f0613\",\"/knowledge-medium/pr-preview/pr-507/src/editor/autocomplete.js\":\"93110e8c2853e72e\",\"/knowledge-medium/pr-preview/pr-507/src/editor/codeMirrorExtensions.js\":\"c3c8d686e9247dbb\",\"/knowledge-medium/pr-preview/pr-507/src/editor/contentFlush.js\":\"a4424b8df65ff35c\",\"/knowledge-medium/pr-preview/pr-507/src/editor/defaultInteractions.js\":\"cbff6b3ecb271972\",\"/knowledge-medium/pr-preview/pr-507/src/editor/editSettleSignal.js\":\"efcb3ac2192493fa\",\"/knowledge-medium/pr-preview/pr-507/src/editor/insertImage.js\":\"fce4e5e4b77db09d\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceCompletionRange.js\":\"f019314043576545\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceTargetTypes.js\":\"10a3a44a10232e47\",\"/knowledge-medium/pr-preview/pr-507/src/editor/syntaxContext.js\":\"569312d24e0a704c\",\"/knowledge-medium/pr-preview/pr-507/src/editor/triggerMatch.js\":\"4f4a440400521f07\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/AppRuntimeProvider.js\":\"e3283559956a3ecf\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/BlockFocusShellDecorator.js\":\"d545d032aa1dca34\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/ExtensionRenderBoundary.js\":\"d9b2977c867dfd58\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/PanelContentRecovery.js\":\"8b5d8bc4e597faeb\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/apiCatalog.js\":\"f2ec9b076812dec5\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/appRuntimeController.js\":\"3f35c205300abf17\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/approveExtensionHere.js\":\"94ba5f007ed02f92\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/armedCutAppMount.js\":\"21e083c68e4c1b1b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/batchableKeyedStore.js\":\"2b1a5ce152222468\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockInteraction.js\":\"6803b4fc3617e52e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockSelectionAction.js\":\"ef2e1544f4257a49\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/buildApprovalRecord.js\":\"57cc98f5d25c0f68\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compileExtensionModule.js\":\"cf33ea1ab284de49\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compiledModuleCache.js\":\"c7cb943eacfffede\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/confirmExtensionApproval.js\":\"7cdd962c7489e014\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/continuousGestures.js\":\"95d93a4103af46c3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/core.js\":\"b5af316ad8c81461\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/defaultRenderers.js\":\"1a7e34eeb3d0ebe9\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/definitionFanoutAppMount.js\":\"b77a3746df880f5d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dialogAppMount.js\":\"dec81f02b9e8599f\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensionSeeds.js\":\"748439be275e4246\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensions.js\":\"a94f0876a34be637\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/exampleExtensions.js\":\"7747a1002c1f7b76\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionApprovalStatus.js\":\"f70bf87f0bc720b6\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionImportPolicy.js\":\"6d26f5def83c9665\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrorToast.js\":\"f528898df388c65a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrors.js\":\"09525761fd63f6bd\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLookup.js\":\"680ddbaaa8c57d41\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionToggles.js\":\"a8a0a45a768dff5b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionUtilitiesCss.js\":\"a2f7cb3a591aed85\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionsUnderReview.js\":\"5ff8f3fcfa690048\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/kernelPageDeletionGuard.js\":\"f984b36df6291fcd\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/liveRuntime.js\":\"42421bf5625be03b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/normalizeExtensionSource.js\":\"f23a72c116f8988c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/openExtensionsSettings.js\":\"be32191d76a1a2c9\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/overridesCache.js\":\"2f9eff4c3555787d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/pluginIds.js\":\"a2ed3c5b5798fb63\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/processorRejectionToast.js\":\"0b710e52827ab28b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeActions.js\":\"0fc57468f96a2dbf\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeContext.js\":\"50914070e37fae67\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticAppExtensions.js\":\"9583cf9b550c4e1e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticDataExtensions.js\":\"f2782d28cc2fd277\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/toastAppMount.js\":\"eb99088946b965d0\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/transpileExtension.js\":\"7f15cc32c95cbf71\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useOverrides.js\":\"e68cb3912b2393cb\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useShortcutSurfaceActivations.js\":\"82cbf7c46333e1a2\",\"/knowledge-medium/pr-preview/pr-507/src/facets/discoverToggleTree.js\":\"b9ac6b3974070e4b\",\"/knowledge-medium/pr-preview/pr-507/src/facets/facet.js\":\"3997c9c4cbcc419c\",\"/knowledge-medium/pr-preview/pr-507/src/facets/resolveAppRuntime.js\":\"27ef747780d1eba5\",\"/knowledge-medium/pr-preview/pr-507/src/facets/runtimeEvents.js\":\"0d4c16631199d4e4\",\"/knowledge-medium/pr-preview/pr-507/src/facets/togglable.js\":\"16cec26cf89fb2d8\",\"/knowledge-medium/pr-preview/pr-507/src/facets/variantFacet.js\":\"5229fc2821c6e87b\",\"/knowledge-medium/pr-preview/pr-507/src/facets/verbFacet.js\":\"d0723639e02910bd\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/block.js\":\"f9bebfdd664ea901\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/focusedChild.js\":\"60e0e77bbed636a8\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/propertySchemas.js\":\"069c2ca64c1bc4b3\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/typeRegistry.js\":\"55795a9c9bf383d2\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAncestorCrumbs.js\":\"c040ace29a3a4c83\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAutocompleteListbox.js\":\"37ab6fa7e19f6c2e\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedSearch.js\":\"d8c6161e651dfbf2\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedValue.js\":\"5fea116f8315f909\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useFacetValue.js\":\"ca0c628ce8466395\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsFocalRender.js\":\"8c17fbb710e39fde\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsReadOnly.js\":\"fe4760909b85d77d\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMaterializeBacklog.js\":\"0fd0f8088e6f83ab\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMinuteClock.js\":\"7da16045a18af7c3\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePanelLayoutProjection.js\":\"1836d40e10a21bda\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePendingInvitations.js\":\"ca840c45fe626ca4\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRendererRegistry.js\":\"916ef91657b8ad18\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRetainedFieldRows.js\":\"6506630e522c54ff\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useWorkspaces.js\":\"8d0ffa520e74728e\",\"/knowledge-medium/pr-preview/pr-507/src/lib/utils.js\":\"a93e56091bf11b52\",\"/knowledge-medium/pr-preview/pr-507/src/main.js\":\"cda173407c2617e3\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/MarkdownImage.js\":\"626aa271a6bc392d\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/blockSeparators.js\":\"62fe9fa3d0d637c4\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/context.js\":\"d0489a8bf27012a2\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/defaultMarkdownExtension.js\":\"51ebc98ce0a39f3c\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/extensions.js\":\"1b05aea4b980b426\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/renderMarkdownHtml.js\":\"35019cecc7c073fe\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceLines.js\":\"8c75a2907723d4dc\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceSpan.js\":\"bcba18d9624a3c01\",\"/knowledge-medium/pr-preview/pr-507/src/minimal-editor.js\":\"9e34d17ed799ad44\",\"/knowledge-medium/pr-preview/pr-507/src/paste/armedCut.js\":\"e727bde7dc241485\",\"/knowledge-medium/pr-preview/pr-507/src/paste/captureMediaVerb.js\":\"0b2565032a69373c\",\"/knowledge-medium/pr-preview/pr-507/src/paste/clipboard.js\":\"59ea2b48f9ac54bd\",\"/knowledge-medium/pr-preview/pr-507/src/paste/decision.js\":\"3d092ee5cf492592\",\"/knowledge-medium/pr-preview/pr-507/src/paste/operations.js\":\"558673dee5b3ebd9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/AccountHeaderItem.js\":\"6c83920db425ec87\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/index.js\":\"b34748d1143bb4c6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"2bf2879b39851f96\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askAgent.js\":\"7dac10cd3d458f58\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askedStore.js\":\"04f2fd6d2e9383ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"dd129887541dc419\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/chipState.js\":\"a7454764f44dd9c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/dataExtension.js\":\"efcf5961e57265f4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/index.js\":\"48f59e345002e5ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"984e6122e53fd220\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/retryAgent.js\":\"f79d017c3fd2f1e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/schema.js\":\"a8389411115151f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d04f6729602435dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/BridgePairingDialog.js\":\"c97008627151312c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/addMedia.js\":\"77ff26de89c7fe14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/backlinks.js\":\"0a6ad1d869bc1614\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/block.js\":\"bd3a3c7d90a24574\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/context.js\":\"370f27050eac892d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/displayIds.js\":\"4ecbef09fb1337e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/index.js\":\"a1267d67d37a02c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/outline.js\":\"6ffa7fac1b3a3f18\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/properties.js\":\"041d23062f712e03\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/refs.js\":\"d28d29cb928d730f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"787665d4c4ae06f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/search.js\":\"ae9dda515460179e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/shared.js\":\"a69e802013c1127c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"8581e02fddd031cc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/text.js\":\"bf13e68d97d6c41d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentWrites.js\":\"915ac668b8b74906\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/authoringCatalog.js\":\"8a5888dcbc8b212d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/blockRefTargets.js\":\"607da978ac05e2d6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridge.js\":\"4e72c7154734fe82\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridgeLoop.js\":\"dc2cde3c4f508537\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/changeHistory.js\":\"5e384ec20de7e7f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commands.js\":\"6a5a1b1d19105a02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commentsCommands.js\":\"e6d5fc939ffb89b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataExtension.js\":\"c7b0eba2cc0a6a3c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataModelGuide.js\":\"3d183318b3614d4d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dayPropertyInputs.js\":\"bf473a35213a71de\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/describeRuntime.js\":\"cf90633063e9864f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/extensionLint.js\":\"1ccd44ec3fa428e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/grainAudit.js\":\"cf39cc4b17b57737\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/healthCommand.js\":\"66b762e40b364fcd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/index.js\":\"5b6c3931a90ee9ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/presetIdentity.js\":\"81d2b23dc65e91a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"adec1ebebfa72820\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/readMedia.js\":\"a1b745c46061d3cc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/schema.js\":\"128a3f0b4de5be74\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/serialization.js\":\"cb43307a4c275deb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/targets.js\":\"7d6977189320a4f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/tokens.js\":\"0df0b28566cd5665\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/watchEvents.js\":\"0f75b1f0b4e6d056\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/workspaceGuard.js\":\"987fd276d2a08ef5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/writeCommands.js\":\"1d959b0c5ca77533\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/AliasCollisionToast.js\":\"b74c4aeea04c53a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/DuplicateNameBanner.js\":\"694d8c727c2a4a6e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/collisionMerge.js\":\"9a914fe75327871a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/dataExtension.js\":\"bb6a63908a736e64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/index.js\":\"f6b58eb9bf047c5d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/mergeCollisionAction.js\":\"b19ce6c094be9702\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/pageStyling.js\":\"54e61c429badb94d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/rejectionToast.js\":\"c6b5980a5fd1690b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/syncProcessor.js\":\"aa300ddfb5724a72\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/actions.js\":\"1143656ce6881858\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/addComment.js\":\"374f10ca1658d150\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchor.js\":\"5b1f4033901d1157\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchorState.js\":\"c653bfd852b6d636\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentCard.js\":\"5e0365f018ead304\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentLinks.js\":\"d8c974babdcc0dde\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentMoveActions.js\":\"6e3f1fc474b0cf98\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentTargetPicker.js\":\"d4f0d5ba0896e8e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/confirmThreadDeletion.js\":\"1f16dfb629594e1e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/container.js\":\"82a73580cf7893a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/dataExtension.js\":\"975721ea48de1080\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/deleteComment.js\":\"a4befb18c2d2bf7a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/highlights.js\":\"58da84bf9805897b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/index.js\":\"26c5c8c0b8ba2e54\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/linkedCommentsPill.js\":\"9f7c7b5b989e974f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/margin.js\":\"1fd9d9154e23184a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginAnchorLinks.js\":\"5e7856af519db581\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginSchema.js\":\"e949745cd9cb3a29\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/newComment.js\":\"ab466a60217396e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/placement.js\":\"cc9d815388ef4ff7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/queries.js\":\"776762deb41358bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotePosition.js\":\"85d27e5e3b994698\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedIn.js\":\"6417093a0108acbe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedRange.js\":\"24b80f6a84063f36\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/rangeRefs.js\":\"267ae847f8c74f65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readHighlights.js\":\"f18cb7b6d3f5288d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelection.js\":\"ede37e9568926713\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelectionUi.js\":\"bf259c91e70500b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/reanchor.js\":\"98142b5dc3250bfb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/schema.js\":\"8c21c5a213c2c635\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scope.js\":\"a975ad1b60e70849\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scopeThreads.js\":\"d73966fc40382979\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/splitRetarget.js\":\"581dc3ade368af25\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestionCard.js\":\"0abfd0a519c30233\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestions.js\":\"1c980b5a61503525\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaries.js\":\"2542668f1513b434\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaryBatch.js\":\"4ab09ea992c836fa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/surface.js\":\"9f029b3c6ea82d9d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threadNavigation.js\":\"d6c7dff6c3fd2ff8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threads.js\":\"f0e6f47555fcae68\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/ui.js\":\"f1bd40c29064dbc5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/uiStore.js\":\"be5ba7c55e42028a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/appIntents.js\":\"8d516b4862354db2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/confirmSharedContent.js\":\"5a49599411da0c5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/index.js\":\"ab5b58b349ffe206\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/index.js\":\"03899745051eaffb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/status.js\":\"7cc2444de644b344\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"f33efc21ddf5001d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaBlockRenderer.js\":\"b7fec7e8032f3300\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaDownLaneReplicator.js\":\"19244c39a07d19fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaUploadReconciler.js\":\"b34c9ab91820a125\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetDownLane.js\":\"0a4a619873e5c257\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetResolver.js\":\"f382af954728349f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetUpload.js\":\"e268a36c184557dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/attachmentCleanerIO.js\":\"3f18a50d020928f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/supabaseAuditIO.js\":\"4be35a868b50f40a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/blobStore.js\":\"63bbba7ba9c2b135\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/browserMedia.js\":\"254da60c11c08b75\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/byteStore.js\":\"161fcd2fea8e3fd5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanerIO.js\":\"02026a524621f6b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanupAttachments.js\":\"15350c7ad5d89db4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/dataExtension.js\":\"1c04b80f022a20ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/downLane.js\":\"d680dd93e5f0be27\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/index.js\":\"bf308d9e38a461c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/insertImageContribution.js\":\"34706338c01918e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneArming.js\":\"3fa5131f8943a10a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneLock.js\":\"9eeddfb7e797f5cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaBlock.js\":\"ed225c6d59bdd735\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaCapture.js\":\"1ec78590a8d4cea3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaLanes.js\":\"11c466e1b241b075\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewers.js\":\"66f971499fd2cdfa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewersFacet.js\":\"0716325070eb76ff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/pasteCapture.js\":\"7cb57d3cafc7a547\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/resolver.js\":\"3027319f3f5ab4c1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/retryUploadsAction.js\":\"392b45eb20bfee96\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/storagePaths.js\":\"ff951aa26fc6dac8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadDrain.js\":\"6ab6ac2977588e69\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadLaneStatus.js\":\"82474b8d30a757e8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadReconcile.js\":\"23f467857df8e090\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadRecovery.js\":\"aee51a1c2904ef93\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadStore.js\":\"1565f92e2765ec09\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/useAssetObjectUrl.js\":\"4b3d1ed804a91e2e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"78e6dc738b2f1ee3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksViewSection.js\":\"089aa53e53896c5b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/facet.js\":\"e5cbc246edaad87c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/index.js\":\"d61631b0ad3a7c97\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/prop.js\":\"78ebca03d03816ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinkFilters.js\":\"5833c2e663189b37\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"064fed224d06fe0e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BlockEntry.js\":\"f1bc5619a9ee412b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/LinkedReferences.js\":\"67b371bedbc69518\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"7cdd51266e94e5db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dailyNoteDefaults.js\":\"5218802cd2272ec0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dataExtension.js\":\"494b83bbe3207b30\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/edgeExclusions.js\":\"697c3f69a786aacc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/filterProperty.js\":\"5b4c1927bfcd5724\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/index.js\":\"ed7a9bfb8894aa32\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"07de96eec034b694\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/applies.js\":\"111f1fecbd7a5f33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/countQuery.js\":\"048c4dc105f2b609\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/expansionStore.js\":\"07b9303d2316f3ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/index.js\":\"1286f2fe6590669c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"074b79162cf94c32\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/presentationInvalidation.js\":\"d41baac861b3100d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyEditorOverride.js\":\"8bb696c88535b1f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyFilter.js\":\"31754f8a850f0c9f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/query.js\":\"770d9b6b94043b3d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/resolveFilter.js\":\"beb84364db870d94\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sourceBatch.js\":\"14d58c8b2bca942f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sources.js\":\"02c2eeedbdf8a83a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useBacklinks.js\":\"998a71a666968f02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"47a48b0f79adac5a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayCelebration.js\":\"ad39256911e3be27\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayOverlay.js\":\"8234a614f5c24ed1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/gate.js\":\"54fb87cd761a10ea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/index.js\":\"45aeab76a699a4a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/wolfTheme.js\":\"16853941fa299464\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/BlockDragLayer.js\":\"00a156290db8cb50\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dragController.js\":\"c72f6a63edb7a603\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dropTarget.js\":\"254fba11706ebf5d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/index.js\":\"c9ea3e0c986a600a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/projection.js\":\"6723a89c0765b275\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/BlockMetaCard.js\":\"10c8d60c76e75e92\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/index.js\":\"0f375d2ce182b246\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/AddTagDialog.js\":\"ba23763aae006a8b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"b9ff9d6d265a5586\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/TagNameIssueHint.js\":\"d33fb64a337f840b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/addTagAction.js\":\"6111e6702831b948\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/appendTag.js\":\"232f1404684d730a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/config.js\":\"bb84f68afbf9f39f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/dataExtension.js\":\"f2c43b9633dc915a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/index.js\":\"3aeab89e5e4184ac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/propertyEditorOverride.js\":\"fc05ce692f8d66eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f75d16fdbea289cd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"7fb62b628f5ef01f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/Breadcrumbs.js\":\"25e3e57519bd0292\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"d615ebd2fb3217d6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"220ee48be4ae674f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/index.js\":\"c6fd83a916a51813\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"fe07acba53acb0a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/CharacterCountItem.js\":\"f21f2266a33f8bc5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d2bf3b66fbf919c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/actions.js\":\"ff1e8025af0f96c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/blockType.js\":\"5f7cbf2ae73035b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/charCount.js\":\"9699a4151cc192ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/dataExtension.js\":\"2a8c26cf178cccfe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/index.js\":\"a580fc556383986f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/profiles.js\":\"b5d3c76894f2e911\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/properties.js\":\"e06eefa505c34bba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/subtree.js\":\"5e87890948389254\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/textCounts.js\":\"76cc413e13d3f501\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/colemak-keybindings/index.js\":\"ec903638cd7edea5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/CommandPalette.js\":\"e0fbf5f14d72604f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/HeaderItem.js\":\"b71ec6a91c8d95d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/context.js\":\"2ce9f0adf17e2b14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/index.js\":\"74353e64d06742eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/selection.js\":\"88797b6c07b1888e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/toggleStore.js\":\"e0e9f800017fcac7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/useCommandPaletteActions.js\":\"d2c75e44224e1a3d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ContributorBadges.js\":\"23d8062e52fc95ed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ProfilePicture.js\":\"9f6dd428f7909948\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/author.js\":\"f18d82496ff83b62\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/codeMirrorExtensions.js\":\"8335934b559da9f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/dataExtension.js\":\"1b23278f57101b24\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/index.js\":\"e53d35f891461870\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/mentionAutocomplete.js\":\"a0b4ca0665058cfb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/processor.js\":\"a4f69d61b46a98db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/profiles.js\":\"ee582a58ab4ef973\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/queries.js\":\"bc152c31501ef16b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/schema.js\":\"bb48b87b262f29d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/useCommentAuthor.js\":\"6e779da35d963d2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"3b7e3bf6f04eecbb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/followOrigin.js\":\"5b23cbff5eb47226\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/index.js\":\"43cc03e9c86cae5f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0beb9949d0dd1c1e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"82eea2b5e6c90739\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/CalendarGrid.js\":\"bc77f4a73d1abeb2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DailyNotePicker.js\":\"06a319700e9bedf2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"4df134da3841bcf1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateNavDecorator.js\":\"bef019227f519154\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateScrubOverlay.js\":\"99805cc374c065d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayPropertyControl.js\":\"ea6a5205dff5f050\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f0a62b4f0c1f9fc6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/HeaderItem.js\":\"c1c8b4f61dde3e81\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/ReschedulePicker.js\":\"dce33e0431f9d6b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/SpreadDatesDialog.js\":\"7774e43b9228261a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/actions.js\":\"7a7e54b92c88ec9b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/blockDateAdapter.js\":\"7040a30f1b95783b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/calendar.js\":\"08abc23c1949976e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dailyNotes.js\":\"eef592087775f755\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dataExtension.js\":\"027428fb66ca095a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubActions.js\":\"a0c10e7cf8ab2b45\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGesture.js\":\"66effb540e78221d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGestureActions.js\":\"dd12bcb72ea42057\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubRecognizer.js\":\"444ee9a01424134e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayProperty.js\":\"bbae8313e24642e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"d5a89ae3d07c21e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/deletionGuard.js\":\"81219ef59ae2d977\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dueQuery.js\":\"7b37930abb352b09\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/index.js\":\"6fb1dc9236b20ad5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/landing.js\":\"7d3dcae4b82907a7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/localSchema.js\":\"1b5d1ee0b195c2d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/referenceDateAdapter.js\":\"93eeb523b840b132\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/rescheduleAction.js\":\"617bd9e0876cf098\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/schema.js\":\"901f90eb62d03653\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadBlockDates.js\":\"e52d103013799e96\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadDatesAction.js\":\"c10d8d1218b7d471\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/today.js\":\"d7c6b0db9c2f3d3d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"1ccccf8184b61fe5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"7d5519a9d3d27c2f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/audit.js\":\"b93336d9587a6007\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditAction.js\":\"1e0cc3159cfc8724\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditRanges.js\":\"3d418ef6d8637f07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/diagnosticsSource.js\":\"a187bce3e888d060\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/divergenceScan.js\":\"162e3f01f2259f92\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/index.js\":\"6eea8a6e3865aca8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b001f5ea54b1db8a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/referencesMirror.js\":\"f52915b9b252296d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/rowJson.js\":\"78013a4e93168378\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/schedule.js\":\"7deaa55d7c4b1a54\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/store.js\":\"3f167d1a9e97aed3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/action.js\":\"e43cff36e533da87\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/index.js\":\"f439773364bdde1c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/plugin.js\":\"a727b3918826e583\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b0acca49b1ebfbb5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/actions.js\":\"c27492637e4e176a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/changeMarker.js\":\"c844c0a6ee7d25bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/diagnostics.js\":\"63b34db0d75c0bb1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/fileSystemAccess.js\":\"b09f498ccc62e6dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/filenames.js\":\"ec3890ca2a27130d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/index.js\":\"27fe8e8c7991bdcc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/mirror.js\":\"4eb55d636a1f7bae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runLock.js\":\"8c05677f88dcda3c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runtimeHealth.js\":\"9869f0912437153f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/schedule.js\":\"c85bd36fd833c2e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/store.js\":\"744ea8d8ceaf8529\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/index.js\":\"bdb1f221b0815e98\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/themes.js\":\"99ab530ce06cfa40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/facet.js\":\"0627455f318aafed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/useDiagnostics.js\":\"81f9b524a0ead48a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/dismissals.js\":\"6d196fde8e178be3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/index.js\":\"55be98e1c6eb63f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/status.js\":\"2363ab94993187c2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/store.js\":\"bb9c4959de1d8ca7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"f1099d2bca4128fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsSettings.js\":\"eabc2fb090393c5d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/actions.js\":\"b00d090b0790588d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/config.js\":\"a5ab6493983b5bc6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/dataExtension.js\":\"d7d2a18eccce72d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/effect.js\":\"b87666130f87fe73\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/index.js\":\"7793043b1b8dfa83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a3886d782a247a2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/useToggleTree.js\":\"5006bafb2ab5611d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/ExtractTypeDialog.js\":\"4e01beead21b7996\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"b0862de02b68b20c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/PropertyShapePicker.js\":\"ef15f39db567ae6d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/action.js\":\"c6d1dd4b73418b07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/index.js\":\"c755067017fff392\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/FindReplaceDialog.js\":\"84a10b70b6e21958\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/HeaderItem.js\":\"8a8b4449e6278b69\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/dataExtension.js\":\"7bc72c920407502c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/index.js\":\"77dad04b3a21a3cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/search.js\":\"48511f6ff8274418\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/toggleStore.js\":\"6315e07e7bbf9eb2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/LocationPropertyEditor.js\":\"32b751af6ccbd6bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/MapView.js\":\"3c9f55c4cdf57edf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/blockTypes.js\":\"7d3769dea90566f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/codeMirrorExtensions.js\":\"25aceea996fcb32e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/createOrFindPlace.js\":\"826828cc74abb118\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/currentLocation.js\":\"aae16101d519c3b1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/dataExtension.js\":\"a34a19a8a016cdfd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/geoContentDecorator.js\":\"110ef8137b09a89c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/googlePlacesClient.js\":\"fde58e87ef96fb67\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/index.js\":\"8ad9061dd47033d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/locationsPage.js\":\"41e263b76cefb547\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/mapViewport.js\":\"0d4fc3cbbebfb9d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/pickCurrentLocation.js\":\"96bd36ed729c2bb8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeAutocomplete.js\":\"1f31a762dde681d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeNameCollision.js\":\"ee2fc8d58ce153d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/properties.js\":\"933b24080b4583d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/propertyEditorOverrides.js\":\"b4ddd201039a3609\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/query.js\":\"13fefdfbb632189f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/usePlaceSearch.js\":\"9251c5fbdd6c96f3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"239689a07335d55d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"478759222d7b1477\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"63d6df9f14a71afb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/config.js\":\"fb08bd528941be75\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/dataExtension.js\":\"cc39d19fbd55a185\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/facet.js\":\"d867bcc534d1a5ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/grouping.js\":\"fcefd4a002473b35\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/index.js\":\"7db23f6dea75d84d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"28eeba8175aa39f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/query.js\":\"adf3c2cfe037834c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/resolveConfig.js\":\"f609f5f815a70905\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"54ca0ba3fc776c32\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"bd5f88a785580d34\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlDocumentContent.js\":\"2d16942e8d6baee3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlFrame.js\":\"9f614093d4856e9f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/actions.js\":\"a09a4fb060e6c558\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/blockType.js\":\"9ffab288d50c4983\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/confirmRunScripts.js\":\"e71276f34819a7bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/dataExtension.js\":\"4b5ace3950dee67d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameAnnotations.js\":\"207cd627f4087b03\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameDocument.js\":\"c5b140c1e9177e45\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameTheme.js\":\"63b0dfb23985ac5e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/index.js\":\"60a975e793d74827\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/scriptConsent.js\":\"a798b9804ce3494d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/sourceMap.js\":\"c8bdd2d2be39c1fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/useDocumentScripts.js\":\"eb2ebcbc0925c8e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/index.js\":\"1d7c8f78074e9c2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/record.js\":\"db37dd0ecda12aa6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/recordStore.js\":\"44c260b1b3f69165\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/responsiveness.js\":\"b1b43ae821216a1c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/schedule.js\":\"db8c5e2161664368\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/sessionContext.js\":\"96904b6d04e20e2f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"8418b75c70d8a52f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"6209bd684d6ee8f2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/actions.js\":\"645086170d7c5c46\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/config.js\":\"dd665377fee32de8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/dataExtension.js\":\"7705a8f803045d51\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/effect.js\":\"fed9ae3b00178e58\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/index.js\":\"097e12d062f3522e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/keyCapture.js\":\"ff85c77a22eae784\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/overrideStore.js\":\"a5c798d696469538\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"28042511e7e8163b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/HeaderItem.js\":\"c7bfa63375b07778\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/LeftSidebar.js\":\"261895a682face27\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/actions.js\":\"e60b1026848397ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/facet.js\":\"192e727de7682838\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/index.js\":\"f0fb71a309c5c062\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/shortcuts.js\":\"45717c503d39f508\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/toggleStore.js\":\"263134537be375a4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/MergePicker.js\":\"eb2d080c30275a5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/index.js\":\"5d89316ead615222\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/mergeAction.js\":\"8d9f2b58f753d9a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/strategy.js\":\"bd747e77beb23d2e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/Button.js\":\"fb21cd4269fae690\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"0aeffd2e18fb7f4f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/defaultItems.js\":\"dc3d0407ae5856ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/facet.js\":\"5590bb0c8c62f5f8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/index.js\":\"c77c69a8d042deab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b39529aa305a7557\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/actions.js\":\"3fb2da1b8309f116\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"3e82d992a28d7ada\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/facet.js\":\"de5236ef12b66a8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/index.js\":\"298da43bbf1a5373\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d90f76a865baccf9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/blockSubtreeMembership.js\":\"ef72b8c7e4eb26a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/contextMenuItem.js\":\"05d93f4e07e17afb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/index.js\":\"07efe4e1c49b4b47\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveAction.js\":\"e954bee92c14e0c1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveBlocks.js\":\"113c24f1c7708f02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/selectionAfterMove.js\":\"086654d9a7df1bd9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/TutorialBanner.js\":\"b3891842bc8a685c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/action.js\":\"945c6141eb2c24ff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/bannerDismissal.js\":\"99e67436274ff907\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/documents/cheatSheet.js\":\"3a6c9687792bd444\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/index.js\":\"a3a643baa97633e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/keys.js\":\"b65f9304cdf5c7ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/landing.js\":\"aa8efaeea9b50155\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/outline.js\":\"fbe7b90712faa523\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/seed.js\":\"9b1e2476145a741c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/PerfTrendDialog.js\":\"5cceb2aa1e51c29b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/analyze.js\":\"800cd12a61070d93\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/diagnosticsSource.js\":\"d68f8a653d7f5bd1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/index.js\":\"db1a0ca4cf0546a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/load.js\":\"e99075255f1e9f9b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/monitorRun.js\":\"60c7ac09c8b346bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/schedule.js\":\"501e93062e442a87\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/series.js\":\"5845a35d21bbe22a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/store.js\":\"2a4998636c6a71ad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/trendAction.js\":\"ec1c122f56ec8fdb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/verdict.js\":\"9a2f747173dcd53d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/clickToEditAction.js\":\"ce22d7862ef324bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/index.js\":\"d25cff58ce1924bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/interactions.js\":\"b8ba13b4e4b2cfa7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"eb571adf70db5968\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGate.js\":\"822c040ff0e13ddf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGateDialog.js\":\"09fdff46a6b4b01e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/action.js\":\"b7ce68b975443354\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/index.js\":\"bb270c7b0cee0432\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/localRunMessage.js\":\"67773d6ea489f4ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/plugin.js\":\"5f6c898c01032401\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/progressReport.js\":\"7f1573c49fe17c40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/sweepProgress.js\":\"56f5370cccdfcb65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/FieldRowRenderer.js\":\"f60050799e10043e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/ValueRowRenderer.js\":\"56698c6fb64cbe5f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/actions.js\":\"48040f09e45c331c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/autocomplete.js\":\"8fb0de73cb77f8d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/fieldRow.js\":\"d1b77064534caf7b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/index.js\":\"61d30372a739a99a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/referenceWarning.js\":\"1de4ce08b44021eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueAutocomplete.js\":\"a0af49031b724464\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueSchema.js\":\"c198008f6aa3bcdd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/HeaderItem.js\":\"f81d905373d33deb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/QuickFind.js\":\"fb9ff9bba9666314\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/index.js\":\"4492180a81f47b03\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/recents.js\":\"3cdfe30ae444d772\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/resultItems.js\":\"80cba468ed71b11a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/selection.js\":\"008b7cf2c464a8a4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/toggleStore.js\":\"31ee89322a432585\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/HeaderItem.js\":\"d57f0b66ed4fc10c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/RecentsPageBlockRenderer.js\":\"024eafe99f149b8c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/grouping.js\":\"266ea76eb3cc5520\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/index.js\":\"217f52ca00505cc3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/target.js\":\"113791331bdbd53d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/codeMirrorExtensions.js\":\"aeff9132162badd3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/contentPrefill.js\":\"18f1b8b1dd92e63a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/dataExtension.js\":\"09a9e9c0d2ccb6b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/index.js\":\"dd4a9bd8b8b19d1b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"ae567246997906b1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/invalidation.js\":\"599c14dffcf49f41\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/localSchema.js\":\"8cf3890003c6c063\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/index.js\":\"1f461a1d3d307a67\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"7eb952084faeb1e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/index.js\":\"4fb7597a43862ea2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/referenceNode.js\":\"4542dfea88b5955f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/remark-reference-occurrences.js\":\"2d39a2972902ed43\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"821d3940f95f75e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/index.js\":\"bb6555033b9dd468\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"171d49c55e4abce9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"e7c741f4064810ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/mergeRetargetProcessor.js\":\"e206d2d0e771677e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/parseFence.js\":\"1fc2ea012d088389\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceParser.js\":\"37801dabee4baff5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceProjection.js\":\"8d28ccdb82e18c36\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referencesProcessor.js\":\"9f8dafcf296b6001\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/renameProcessor.js\":\"6349760bfe863c25\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/spanReplacement.js\":\"7ea4559c3fbe83f2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/htmlToOutline.js\":\"1935a0b3d2c0b8a8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/index.js\":\"e16e07e3c4371439\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/normalizeClipboardDom.js\":\"eb438dfcf1070e4a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/pasteDecision.js\":\"2fca73aa80522265\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/action.js\":\"06a23fcec4c9f251\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/blockIds.js\":\"a736522edfd82bf9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/content.js\":\"eaf493d47274d6bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/effect.js\":\"026cb857cf360f7f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/ids.js\":\"2cc31206281e33e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/import.js\":\"5288521c69f74c1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/index.js\":\"96b3e831395ffd16\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plan.js\":\"def31511be7e9323\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plugin.js\":\"34979600c6fcd188\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/promotion.js\":\"def28fea06f0d568\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/properties.js\":\"e9452ab0634df9a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/references.js\":\"ec0b0cd939ee0182\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/report.js\":\"a9d8bb60f14236a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/roamMemo.js\":\"9e916bbd30b82cdb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/runtime.js\":\"c8ac47cbae8b8ec9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/schemaReconciliation.js\":\"988b8c52c5d0c6ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/srsMarkers.js\":\"6ac6af0e673b54fe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/todo.js\":\"b1420abab08cab0f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/typeCandidates.js\":\"cd6d54abae790b00\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/types.js\":\"efdd074ddf31b6f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/index.js\":\"1a012daaae54fe70\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/store.js\":\"2092cdd6c10d2065\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/HeaderItem.js\":\"327baffe6ad56e95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"1c839967a261cfef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/index.js\":\"c42f908c9c43551d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/model.js\":\"b75f6aeb7a561853\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/toggleStore.js\":\"6b35b76164d4e29b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/useKeyInspector.js\":\"48dec8587c031fa0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"dd18382834065c8b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/ShellDecorator.js\":\"bcc47821d2db76d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/actions.js\":\"594b7520e076670f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/exclusionsFacet.js\":\"6897c4703aaf6677\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/index.js\":\"4d9899937326abac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/shell.js\":\"b19582c033668865\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/surface.js\":\"84256186e032cbe2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/walker.js\":\"39aabc0c5445d3b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/RescheduleToast.js\":\"22e912a34f39e5a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/dataExtension.js\":\"911bc03f5cb899ad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/index.js\":\"ed1edcf93284e995\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/indicator.js\":\"7e8c46ac2636a994\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/moveSrsState.js\":\"763cef2935450f37\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"d23092021117ecdf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/scheduler.js\":\"e02668dfe388b55c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/schema.js\":\"29ea04d0830cd1d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"651a7b870f7e24b3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsClipboard.js\":\"073a64d44b9df813\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"06294b6c1220cc9d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DailyNoteReviewHint.js\":\"fc37547a39c4e409\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DeckPicker.js\":\"dcbaab34bfbba8f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewControls.js\":\"8703d49064eedea0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewDeckRenderer.js\":\"18a89f5a43939f02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewSession.js\":\"042fd4fef5f6096a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/actions.js\":\"3df53184f864d8cd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/archive.js\":\"e0b4e8be419975e5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dataExtension.js\":\"f1f4a62496306563\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/deck.js\":\"58f7fe48875fee5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dueQuery.js\":\"40109f593d33c7de\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/gradeDecision.js\":\"ad4e5c95b788c9ff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/index.js\":\"3aac8d1e6c9b4190\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/keyHints.js\":\"f46311f3b782de93\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewCardLayout.js\":\"ada037f581219e80\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewProgress.js\":\"37539809fb7ace1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/schema.js\":\"1f29cd5c82308091\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/useDueCards.js\":\"dec203ca73659dbb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/index.js\":\"777431e8b8afc115\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/record.js\":\"edfdae4a3104fbda\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/index.js\":\"8f5f31bace5fda4e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/persistenceStatus.js\":\"dbfb16834e1c680c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/requestAction.js\":\"71a50cb3010aee0a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/TypeChipsDecorator.js\":\"abdec40101a7b92f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/codeMirrorExtensions.js\":\"0c4c6bad9e4e7821\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/index.js\":\"7e6c8b0382d575bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/typeAutocomplete.js\":\"0a3bf96136552124\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"1b3da0f465772bea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/actions.js\":\"75cfa5515729bcf8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/anchor.js\":\"5170323d4bfc1aa7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/events.js\":\"8f7b4fc41d400d72\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/gestureActions.js\":\"86ae07c1224c15fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/index.js\":\"3ed8fc107ba40868\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"f623a473fccf1276\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/collect.js\":\"3d14905c78999055\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/index.js\":\"523c378660f13a0b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/record.js\":\"e6fee50b99272c95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/RejectionDialog.js\":\"35b5e4ac5b3fe789\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/SystemStatusHeaderItem.js\":\"c93838750750d792\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/index.js\":\"f2ac4f6d54cfabfa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/model.js\":\"dda7a465e5248ffc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/queueCounts.js\":\"da3700dcc85481fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rejectedHelpers.js\":\"a5210dbf2d91f750\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rematerializeAction.js\":\"329c16d9a0aa6a3a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/useHysteresis.js\":\"b7f3a67a3f586fa9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/ColumnHeaders.js\":\"71afabfe18099531\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/QueryUi.js\":\"3aab66d708439994\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/TableLayout.js\":\"7105a277accb9873\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/actions.js\":\"3045fd5d535862d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/cellEdits.js\":\"e4b26b35deff1ca6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/childrenViews.js\":\"ee854774e4e71efe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/columns.js\":\"484f9d60609aa6e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/controller.js\":\"c2d6dcd4745f2d3d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/convert.js\":\"f6c6f52fd589013d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/dataExtension.js\":\"9a82647643c298e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/index.js\":\"c6905a52dc4bf35f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/keys.js\":\"9d15986c6250656f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/model.js\":\"4fc68a54b18fdf16\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/QueryText.js\":\"1cc39f447e1666b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/backfill.js\":\"6709142046ce19ff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/completion.js\":\"ada91cb696d1a1af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/format.js\":\"184ee5f7ed6648fe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/parse.js\":\"a0639628d52d24db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/queryValue.js\":\"37272b97cc791423\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/registrations.js\":\"40af09c584f4477d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/source.js\":\"1dbb4cd7e2d67acd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/registry.js\":\"99ff599cf135869b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowGutter.js\":\"d1e3250636d2d935\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowVerbs.js\":\"f7c05c8050a9dbe1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/schema.js\":\"c41fce838177bd56\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/sort.js\":\"887409950d141c9c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/effect.js\":\"9cdccb58353f6431\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/index.js\":\"ade65b062128de24\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/theme.js\":\"5346cd95e3fd9837\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/actions.js\":\"cb9c90b309dadc5d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/dataExtension.js\":\"c9a6508427b3a091\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/index.js\":\"eee73fd3df401cf0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/schema.js\":\"4b8c27a1ed6f1209\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/TouchSelectionLayer.js\":\"c738a91f15bef2ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/actions.js\":\"95199292ccc47d26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/defaultItems.js\":\"29425798bd74b8b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/facet.js\":\"3e98bfb9ffeabe26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/holdRecognizer.js\":\"0d22345fd77a65ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/index.js\":\"d772b7a255487843\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/UpdateIndicator.js\":\"72eb8c8b30f33dab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/index.js\":\"b32402cd64ebdedc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/loadTimes.js\":\"54c65a6282adebb5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoNotesRenderer.js\":\"03aef97d2257bf37\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoPlayerRenderer.js\":\"dee0697dc4ba8392\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoTimeStamp.js\":\"77108856b8b82047\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/actions.js\":\"eed6e7ac4879d2a2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/index.js\":\"c44bc4435ba66a9e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/markdown.js\":\"2975222ef8b375b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/notes.js\":\"bc2a1e2651998fe6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/registry.js\":\"4b187ac3a534d227\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/remark-timestamps.js\":\"69562903be13b830\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/view.js\":\"ffd5589d071d9b8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/LinkHints.js\":\"9e3d898e3e785e1f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/index.js\":\"c8fa88fd7521cdc2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/model.js\":\"4a9820d85d62b303\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/settings.js\":\"25e1c14e3a77328b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/actions.js\":\"5bbe444e0a249d74\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/index.js\":\"44bef19a867c14be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/interactions.js\":\"f82830e702514229\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/workspace-header/index.js\":\"5455cb4e0c176501\",\"/knowledge-medium/pr-preview/pr-507/src/registerServiceWorker.js\":\"7a729eb5726f69b1\",\"/knowledge-medium/pr-preview/pr-507/src/requestPersistentStorage.js\":\"7ad6a01f4f2919b5\",\"/knowledge-medium/pr-preview/pr-507/src/services/authRequestDeadline.js\":\"8407b08947e96431\",\"/knowledge-medium/pr-preview/pr-507/src/services/authStorage.js\":\"db77224e69a6e01a\",\"/knowledge-medium/pr-preview/pr-507/src/services/powersync.js\":\"1f323cfae4354a91\",\"/knowledge-medium/pr-preview/pr-507/src/services/supabase.js\":\"54581fe945db29af\",\"/knowledge-medium/pr-preview/pr-507/src/services/uploadErrorClassifier.js\":\"f1343498335e4409\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/ActiveContexts.js\":\"bf8e23b99ca49425\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/HotkeyReconciler.js\":\"d0887171ccad12c5\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/WipeLocalDataDialog.js\":\"18c2926a6227245c\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionDispatch.js\":\"425864ad2a6507cc\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionKeyHints.js\":\"122a56831e2b5b6b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionRefItems.js\":\"2cc51b440ca38d57\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/applyKeybindingOverrides.js\":\"116e0930fba5a3d9\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockActions.js\":\"2e2a6224ef80fd55\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockMergeGesture.js\":\"39d95a05c866a877\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/canonicalizeChord.js\":\"917a4293913e7e61\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultContexts.js\":\"d1636d31c8c784d5\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultShortcuts.js\":\"5dc304bdc1e410d9\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/effectiveActions.js\":\"59810893cc43ab8d\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/formatChord.js\":\"93adb2f32fd3d96e\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureAction.js\":\"a78c9de989d2e066\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureBinding.js\":\"3d127802e1a57b20\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/holdRegistry.js\":\"fc3fe0d519d568a6\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingConflicts.js\":\"940f7019acde07a7\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingOverrides.js\":\"a0cfaf264326190e\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/pointerAction.js\":\"e3b0cf7398d4d7c1\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/resolve.js\":\"45b3771c96c4c036\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/runAction.js\":\"28211d478b1c4ecc\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/sequenceMatcher.js\":\"bd4b8ef73ded4dd2\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/types.js\":\"56b4c90c1d94bf33\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionContext.js\":\"af8987457090f1da\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionDiscovery.js\":\"f9386d87b77f2656\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/utils.js\":\"f891f6781c1a7bf7\",\"/knowledge-medium/pr-preview/pr-507/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-507/src/sw/bootStore.js\":\"3a3145826c964bef\",\"/knowledge-medium/pr-preview/pr-507/src/sw/previewDatabases.js\":\"32d150e19ebc65e6\",\"/knowledge-medium/pr-preview/pr-507/src/sync/byteTransform.js\":\"b8c671cc057bd287\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/attachmentCleaner.js\":\"7771b7c77f2f90a4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/attachmentParts.js\":\"efb7356896793ebd\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleParts.js\":\"3ed7f0a4b136b312\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleRecord.js\":\"c4fcc1ecec9329ce\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/manifest.js\":\"f46abf078b776497\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/takeBundle.js\":\"4cbdc853c0b873cb\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/verifyBundle.js\":\"abb740c8c93d792b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/cleaningStage.js\":\"29d4b062592f90b9\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionKey.js\":\"f257e9a7eca49b19\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionServer.js\":\"4316d071b2d6a403\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flip.js\":\"17968f5fb121d063\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flipAttempts.js\":\"9a4f5067e87e4893\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/pages.js\":\"9766c9d688a683ef\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/preflight.js\":\"c55674d8be228241\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/reseal.js\":\"e2e1acddc47e7717\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runConversion.js\":\"651842e01af64c95\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runLock.js\":\"8a5861d73a6c926f\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealing.js\":\"dc4b3c801eb5bf11\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealingStage.js\":\"c6ad138b7df8b676\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/stage.js\":\"7ef5ae81d298132d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/verifyReseal.js\":\"34b1def47fcb9bd0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aad.js\":\"7001f433e42ee12c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aead.js\":\"10b406a25301d90f\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base32.js\":\"79e2624ba3f7ba59\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base64url.js\":\"40e8ba67309e5869\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/binaryEnvelope.js\":\"92ab894b76c391c0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/byteAead.js\":\"5453fa555a7af86c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/canary.js\":\"cd990cade606ec82\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentHash.js\":\"320084334d3047b2\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentKey.js\":\"8244ac3cb4def20c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/derivedIdNamespace.js\":\"be8662903ef17586\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/envelope.js\":\"3102b0066bc82e4b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/hex.js\":\"570b02c018a90ac2\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/sha256Hex.js\":\"d429bb2288c67672\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/workspaceKey.js\":\"b0e1f4acfb5f220c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/conversionState.js\":\"bd6dcf94e1df8f36\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0a8cccf2a833de67\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/pastedKey.js\":\"1275249ff76d6761\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"0ae68c29853a4d11\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b4c15b1264255a53\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/keyStore.js\":\"b17925f2a3701305\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/mintWorkspaceKey.js\":\"df73e452cb68984d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/modePin.js\":\"01749b3addc88359\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/openWorkspaceKeys.js\":\"5024be82a40f897d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolveWorkspaceEntry.js\":\"2fdb15f1d5db1d99\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolver.js\":\"3cfa26bea1b8ff87\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/workspaceAccess.js\":\"b69dc2bb73c89455\",\"/knowledge-medium/pr-preview/pr-507/src/sync/transform.js\":\"96df13eb25d59b85\",\"/knowledge-medium/pr-preview/pr-507/src/themeBootDefaults.js\":\"43cf77be47b22c76\",\"/knowledge-medium/pr-preview/pr-507/src/types.js\":\"d590934fb8084e2e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/ClientLocalSettings.js\":\"2859c46c50896217\",\"/knowledge-medium/pr-preview/pr-507/src/utils/abortableSleep.js\":\"b6f2c1f4d2caf424\",\"/knowledge-medium/pr-preview/pr-507/src/utils/array.js\":\"7ff317cc36faa9d6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/backlinkAutocomplete.js\":\"a579acdff95644aa\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockCrumbs.js\":\"7e6762a3eec88261\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockrefAutocomplete.js\":\"7a610fddc9e2fa9e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/cadencedIdleJob.js\":\"a3b1041e1878ef6b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/callbackSet.js\":\"5c4ab9cfe1264613\",\"/knowledge-medium/pr-preview/pr-507/src/utils/clientId.js\":\"7ffd3838ec29b463\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirror.js\":\"35ec5e061963b2e0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirrorCompletion.js\":\"0108dc259bed702e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/copy.js\":\"52e4ccc7fbb8c7ef\",\"/knowledge-medium/pr-preview/pr-507/src/utils/crc32.js\":\"f2a601d3eb65ae83\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dailyPage.js\":\"0413f0f97e1bb869\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensics.js\":\"77e3676b53157f82\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensicsHooks.js\":\"14c0a71926b41eb0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/deleteBlockThroughUi.js\":\"9ef13258fd2449cf\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dialogs.js\":\"1c37e5b5f138c0e2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dom.js\":\"71c3523905a50d77\",\"/knowledge-medium/pr-preview/pr-507/src/utils/downloadBlob.js\":\"e19c82716542a31e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/drawnWalk.js\":\"a56efa39994516fa\",\"/knowledge-medium/pr-preview/pr-507/src/utils/exportSqliteDb.js\":\"9b7dc273e7b6bab0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fileSystemAccess.js\":\"42312849b27c46d2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/flipSlide.js\":\"68a4fee7b0c79b6b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fnv1a.js\":\"304e7be9ab95ef76\",\"/knowledge-medium/pr-preview/pr-507/src/utils/formatBytes.js\":\"e122cbbd49af2adb\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fuzzyRank.js\":\"8b0d27d586a542f1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idbKeyedStore.js\":\"2c417e0e3c787c12\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idleCallbackPolyfill.js\":\"eb306fa54a94f430\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardAwareScroll.js\":\"475ad3aa89c88613\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardViewport.js\":\"972eeefeec09cb30\",\"/knowledge-medium/pr-preview/pr-507/src/utils/lastWorkspace.js\":\"80b887865f5cbdd4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutColumns.js\":\"004465f2cadec19c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionDom.js\":\"8af76d4c66854044\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionId.js\":\"604f08837e6c9292\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkClickGestures.js\":\"bd337ca4cbf86deb\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkTargetAutocomplete.js\":\"e3ccec0dfb96f41a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbCorruption.js\":\"9eb160c49ad5107e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbRecovery.js\":\"1964e62ed481fa8b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/markdownParser.js\":\"3c4273ab15219d37\",\"/knowledge-medium/pr-preview/pr-507/src/utils/memoize.js\":\"3c77514fc4e493c5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameFieldCommit.js\":\"b899366b3d3c58c7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameList.js\":\"8c39b5f441dedcfb\",\"/knowledge-medium/pr-preview/pr-507/src/utils/navigation.js\":\"941b6f8f598bb4ee\",\"/knowledge-medium/pr-preview/pr-507/src/utils/omnilinerNamespace.js\":\"24a40bc24a8ad6e1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/opfsPageScan.js\":\"09a26e9cca973ce5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelClearance.js\":\"46488b853eecb45e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelHistory.js\":\"66bfe18db3a8514a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLanes.js\":\"b07115364ec19462\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLayoutProjection.js\":\"a4db91357d85aa73\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelScrollAnchor.js\":\"82d267078f04e753\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelUrlFlags.js\":\"f30a56db648d3a45\",\"/knowledge-medium/pr-preview/pr-507/src/utils/platform.js\":\"64ccd7bf0e9e20d6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/pluralize.js\":\"d898ccef597b4b60\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyCreation.js\":\"e38375c780313486\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyNavigation.js\":\"4044d693d629524c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyValueContext.js\":\"1e7eb48ad8997131\",\"/knowledge-medium/pr-preview/pr-507/src/utils/react.js\":\"ef5374fd55346fde\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeDate.js\":\"85d159c26377973b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeTime.js\":\"4a2504b22251c4b4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/renderScope.js\":\"4da285e9ee84f708\",\"/knowledge-medium/pr-preview/pr-507/src/utils/resolvedThenable.js\":\"66651fe3a21060a6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/routing.js\":\"d972fe368ebd29ea\",\"/knowledge-medium/pr-preview/pr-507/src/utils/safeMode.js\":\"479ae551b1b0120a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/scheduleIdle.js\":\"18c750bc5e6e303a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/screenWakeLock.js\":\"75088bdfeccc5cc0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/selection.js\":\"631960c9c2353eb2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/softKeyboardGrab.js\":\"03a72f783f5e1fe1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/startupTimeline.js\":\"8072e6720d486da4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/state.js\":\"c5de6541cce943a5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/string.js\":\"9ed0b83d3348c06e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/surfaceZoom.js\":\"8cf8ea1f45a4523a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-507/src/utils/time.js\":\"d9c780825035b3e4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toast.js\":\"aa680f4fee411e9c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toggleStore.js\":\"45bee68226c93062\",\"/knowledge-medium/pr-preview/pr-507/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/untilStopped.js\":\"75d6197da685bf68\",\"/knowledge-medium/pr-preview/pr-507/src/utils/userActivity.js\":\"f1451c155bd128a1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewTransition.js\":\"f9595d7b7c916fe1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewport.js\":\"74a2c8383f5c3e8e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/webLock.js\":\"7ee3b04ebc7c1b2a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceRecovery.js\":\"13a51a28f5570485\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceSnapshotStore.js\":\"2b17a8190da8d941\",\"/knowledge-medium/pr-preview/pr-507/src/utils/zipArchive.js\":\"1ae0786c7d9801a8\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-compiler-runtime.js\":\"8d62c65072b3b1a0\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-client.js\":\"72b07f034e2164ec\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server-edge.js\":\"631d2503cfbd18f1\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server.js\":\"526838f0b8ffdfd5\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static-edge.js\":\"513f37622dad738e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static.js\":\"d87b0dee9500c6e8\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-test-utils.js\":\"933a45175a3c3a06\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom.js\":\"014dd971421fbbfd\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-runtime.js\":\"e5fe112cffbe7f5b\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react.js\":\"9403e13c3b6a0fd0\",\"/knowledge-medium/pr-preview/pr-507/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

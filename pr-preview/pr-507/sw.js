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
		buildId: "0f9c6f682fbd-07b10377",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/\":\"832caccb82e190b5\",\"/knowledge-medium/pr-preview/pr-507/index.html\":\"832caccb82e190b5\",\"/knowledge-medium/pr-preview/pr-507/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-507/assets/FacadeVFS-HlBkoPE1.js\":\"abb1fc60e8d0bf15\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSCoopSyncVFS-BTxNXBoo.js\":\"41a5fdeac495a17f\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSWriteAheadVFS-CiVRkXPy.js\":\"e30249401df66dab\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-3vra9t17.js\":\"740d30edb5d23e9d\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-BF_A8o3p.js\":\"eb53fe0dd39816f5\",\"/knowledge-medium/pr-preview/pr-507/assets/worker-D2wkgaAM.js\":\"e9357fa44c821009\",\"/knowledge-medium/pr-preview/pr-507/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/pr-preview/pr-507/chunks/app-q_2mHv5C.js\":\"5484670f7900c90a\",\"/knowledge-medium/pr-preview/pr-507/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/pr-preview/pr-507/index.js\":\"35128e241d75e800\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-507/assets/AccessHandlePoolVFS-v-tOVLKz.js\":\"1408a28d40bf4678\",\"/knowledge-medium/pr-preview/pr-507/assets/IDBBatchAtomicVFS-B8J4oErg.js\":\"30e4e14c34f3cb63\",\"/knowledge-medium/pr-preview/pr-507/assets/MemoryVFS-DCZHqwuS.js\":\"03ed463a3841b6e7\",\"/knowledge-medium/pr-preview/pr-507/assets/SimpleOpfsFileSystem-B8BMz0-w.js\":\"e3d14b9ebf53aa14\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-IePrUDTr.js\":\"49289f3ec1984af1\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-Bc57w5F3.js\":\"3270a120332d0595\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/pr-preview/pr-507/chunks/AccessHandlePoolVFS-DGG3_Jrt.js\":\"a72105a015bbe1e9\",\"/knowledge-medium/pr-preview/pr-507/chunks/FacadeVFS-LXH9wLJ7.js\":\"944f285de11d7728\",\"/knowledge-medium/pr-preview/pr-507/chunks/IDBBatchAtomicVFS-4BnFeY_A.js\":\"d0c103695886b335\",\"/knowledge-medium/pr-preview/pr-507/chunks/MemoryVFS-CVWq1Xxl.js\":\"273191f7c53b1e5d\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSCoopSyncVFS-BowERszl.js\":\"2f35407712a037f8\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSWriteAheadVFS-DvPFuIFZ.js\":\"801b91fff1cc2182\",\"/knowledge-medium/pr-preview/pr-507/chunks/Preview-Dbp_q5o6.js\":\"6735c58be809dc6d\",\"/knowledge-medium/pr-preview/pr-507/chunks/SimpleOpfsFileSystem-DKxR3g5E.js\":\"8412c837b25ed42e\",\"/knowledge-medium/pr-preview/pr-507/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/pr-preview/pr-507/chunks/card-CEAwuv3w.js\":\"8b7236e003b961e0\",\"/knowledge-medium/pr-preview/pr-507/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-C9pmYY3E.js\":\"b61de1f45e6a8735\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/pr-preview/pr-507/chunks/freezeExtensionImports-DKdFxZ2q.js\":\"a6f50f9c5d24415c\",\"/knowledge-medium/pr-preview/pr-507/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/pr-preview/pr-507/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-BJGWO551.js\":\"2b416d0d58700909\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-async-eqGwUt44.js\":\"29e1dded544d723e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BJMwleeh.js\":\"3999f187cc2d08f0\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BRTWajVR.js\":\"4b6ab28f5b9f5d71\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-C-lCU0nG.js\":\"bb7fa1c976f2a30d\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CMkWwzjp.js\":\"d9bad5ee26db7672\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CNpZyNk1.js\":\"0569a725b0dd465a\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DdXLcoi8.js\":\"3388a8e267011f04\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-H2kd0g3_.js\":\"f854362a6328d75a\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server-legacy.browser.production-C25ylHGS.js\":\"1b42f9410612d60a\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.browser.production-cdn-lD_T.js\":\"0b4cd21b43e6c259\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.edge.production-Bj8pBAlo.js\":\"54f8260e2a78904e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-gkkUercx.js\":\"31d949503acfd52c\",\"/knowledge-medium/pr-preview/pr-507/chunks/server.browser-CJhmZuk3.js\":\"3e038cd3e4109456\",\"/knowledge-medium/pr-preview/pr-507/chunks/textarea-EoGgytiN.js\":\"86ab6027ef4f3225\",\"/knowledge-medium/pr-preview/pr-507/chunks/ui-Kx6t_LSC.js\":\"1be2783e79b0056b\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-CsXRlXYY.js\":\"8c5b5244a7062778\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-async-Djy41Vm5.js\":\"943e86c20abb023e\",\"/knowledge-medium/pr-preview/pr-507/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/pr-preview/pr-507/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/src/App.js\":\"5e3587c4f0278304\",\"/knowledge-medium/pr-preview/pr-507/src/appUpdate.js\":\"3e3b150e7aae5066\",\"/knowledge-medium/pr-preview/pr-507/src/appVersion.js\":\"711af9f54d888dd4\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/initialLayout.js\":\"ec67d2dd6d01ed63\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/openWorkspaceData.js\":\"848a203d2924d472\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/resolveWorkspace.js\":\"d33de68f2b6ae7cf\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/workspaceBootstrap.js\":\"54305ada33780065\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockComponent.js\":\"0e12d0f3eae90d4c\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockCrumbs.js\":\"1dd8b25649eaaf89\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockEditor.js\":\"8aa2e2dbdccab83a\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockLoadingPlaceholder.js\":\"213d8a4f97b25663\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockProperties.js\":\"3b75d65d3d8b738b\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockSearchPicker.js\":\"204b8dca172a3fd3\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConfirmBulkDeleteDialog.js\":\"d97310036a9abe39\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConsentDialog.js\":\"52e8d7d35b90f1bd\",\"/knowledge-medium/pr-preview/pr-507/src/components/DividerHandle.js\":\"6d033a56355e2fe2\",\"/knowledge-medium/pr-preview/pr-507/src/components/DraftEditor.js\":\"ddcbe7959d836923\",\"/knowledge-medium/pr-preview/pr-507/src/components/GutterPill.js\":\"e2b9a2877679d19b\",\"/knowledge-medium/pr-preview/pr-507/src/components/Header.js\":\"e3a30f5ba770cd54\",\"/knowledge-medium/pr-preview/pr-507/src/components/LazyBlockComponent.js\":\"eea64f59c9ff48f7\",\"/knowledge-medium/pr-preview/pr-507/src/components/Login.js\":\"ac1a80d16954c820\",\"/knowledge-medium/pr-preview/pr-507/src/components/SourceReview.js\":\"c4ca82832d621ab2\",\"/knowledge-medium/pr-preview/pr-507/src/components/ZoomableSurface.js\":\"1df1f18c56b3a113\",\"/knowledge-medium/pr-preview/pr-507/src/components/editModeKeepalive.js\":\"5f86d6e7ac0bf55e\",\"/knowledge-medium/pr-preview/pr-507/src/components/hiddenCharacters.js\":\"2fd8234839cae162\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d90856838615e5de\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"5e380bb4fd204ce1\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefPropertyEditor.js\":\"3ed6f6f735eb4219\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefTargetTypePicker.js\":\"c09fcafba0cce419\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/SelectPropertyEditor.js\":\"8f69871c5cd4c7c4\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/TypesPropertyEditor.js\":\"0e4b28b0bcb55eb0\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/defaults.js\":\"66f24703a394d714\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/kernelValuePresets.js\":\"69cc8917672c3971\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/selectablePresets.js\":\"ff6dbbe04759d9ad\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/typesPropertyUi.js\":\"4cea10c66347231d\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/AddPropertyForm.js\":\"05d7904fbf03cad2\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyPicker.js\":\"3f7d4d0bc008ef2c\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyRow.js\":\"d1940e0e708a6bde\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/Rows.js\":\"33e6d6ce5f562eae\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/actions.js\":\"017336de8377d839\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/declarationOnly.js\":\"86c6c1ce5a1667ce\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/layout.js\":\"2714142011fc814f\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/model.js\":\"53f7cfab7e8b5257\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapeUi.js\":\"2c8b254a8491283b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapes.js\":\"fd5c90f267726a06\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a424ec6cad923b98\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/visibility.js\":\"95fca5caee5c9ed9\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanelSections.js\":\"a0976abf796aebc4\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockEmbed.js\":\"31044ef40217e6b5\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockLink.js\":\"8e5dcf4800f5f2b9\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockRef.js\":\"94ab0754f179b27c\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/CompactReferenceLink.js\":\"2b1e4c79c043161d\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/ReferenceLink.js\":\"4f08f789dbf2dafa\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuard.js\":\"c4762e255429c19b\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuardContext.js\":\"e410a67c03f766e4\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/linkInteraction.js\":\"656dcb600da4bbad\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/referenceLayout.js\":\"2720d2e680ca59ed\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/useBlockRefAncestors.js\":\"eab651c29d8f85a6\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockGutter.js\":\"c6afff174fe8186b\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockInfoDialog.js\":\"bcd4fbc61a604f45\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockReadText.js\":\"9329a451bdc43d22\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockTypeBlockRenderer.js\":\"1f91a9b826590282\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BulletHoverCard.js\":\"64809be53ec71514\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorContentRenderer.js\":\"1df7175633f11391\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"bff3d61f265bd0b6\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ColumnResizeHandles.js\":\"6411ecb36e46ab3f\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"a2e1843f6307547b\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/DefaultBlockRenderer.js\":\"9357ff5ae3d25641\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/LayoutRenderer.js\":\"0c676191ac8e85fb\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MarkdownContentRenderer.js\":\"024a214783ff3502\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MissingDataRenderer.js\":\"49c45bac8b600561\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PanelRenderer.js\":\"40f9ceaa0d036272\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PropertySchemaBlockRenderer.js\":\"b3dd8fd9ded93269\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/TopLevelRenderer.js\":\"a1d942b50ce51d9f\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockGutterMode.js\":\"bc846711f3541030\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockTitleText.js\":\"2b126121b810f2d3\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/layoutRootContext.js\":\"07565e2f1c7bb5e9\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/TypeChip.js\":\"e78967bb32c0de70\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/chipStyle.js\":\"b1d463c2c9b04d72\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/anchored-floating.js\":\"2fecc3efd46cf11e\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/button.js\":\"d505dab99f8ad69d\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/card.js\":\"52c38c8ca6cf7cd7\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/checkbox.js\":\"316ce95bbf7131f0\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/collapsible.js\":\"c1445712e04db24b\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/command.js\":\"da594fcf71b2d693\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/context-menu.js\":\"26d6bb328cf41bba\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dialog.js\":\"8c90c53eeb20f9a3\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dropdown-menu.js\":\"06ec0a5c772b0239\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/floating-listbox.js\":\"f55be9fa204c7ac4\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/index.js\":\"fe27562015228d54\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/input.js\":\"00da6349830c0d4b\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/kbd.js\":\"ad07482215540bae\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/label.js\":\"f60703c508ca6c5a\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/textarea.js\":\"6f1d69003114b078\",\"/knowledge-medium/pr-preview/pr-507/src/components/useEditModeYieldKeepalive.js\":\"c9e0a22d7b37f696\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/BootFallback.js\":\"8c5d2b50f2efe3b3\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/FocusedRowLazyMount.js\":\"c838f235b7c541ea\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LazyViewportMount.js\":\"c906a3c09d468290\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LocalDbCorruptionFallback.js\":\"e6c148d698b5442b\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/error.js\":\"6cdee4262e396a4a\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/lazyMountRegistry.js\":\"aa1ef3c567a5bf91\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/suspense.js\":\"cc88260eb20588b8\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/CreateWorkspaceDialog.js\":\"fda61e627f8e6c3c\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/PendingInvitations.js\":\"0b9ff7909bccf8a0\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/SyncProgress.js\":\"e052b08184e139cb\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/UnlockProgress.js\":\"07729e0f4966842a\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceKeyGate.js\":\"438f1d7c9bd0129e\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSettingsDialog.js\":\"4a286f66aba3e5c5\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSwitcher.js\":\"c5fa6404475105d8\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSyncGate.js\":\"72a368768033f62c\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlow.js\":\"01266bbe0d95580a\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlowHost.js\":\"f6805d6c4e32f1a4\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/EncryptionSection.js\":\"1d5d38ffa7f28a91\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/attachmentPrompts.js\":\"5b55a678c89f595c\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/bundleFolderPrompts.js\":\"681f2c5488d8e3d7\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowDeps.js\":\"1de54a685fe9c049\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowStore.js\":\"e695b3a67f1cea3a\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/flowUi.js\":\"82c799202582b386\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/useConversionRun.js\":\"ee61188484b75988\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/keyUi.js\":\"f72e675f484ffd69\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnKeyLoss.js\":\"bdc67a4566efb257\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnServerE2ee.js\":\"8894899b8ec8ac8f\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/workspaceUnlocked.js\":\"a320de8f38580a6c\",\"/knowledge-medium/pr-preview/pr-507/src/context/backgroundSubtree.js\":\"b6085e7d6f38eb96\",\"/knowledge-medium/pr-preview/pr-507/src/context/block.js\":\"5e0dfb4857c5279c\",\"/knowledge-medium/pr-preview/pr-507/src/context/layoutWsContext.js\":\"dbd1b01ed00a2159\",\"/knowledge-medium/pr-preview/pr-507/src/context/propertyDisplay.js\":\"7933d7be88f75556\",\"/knowledge-medium/pr-preview/pr-507/src/context/repo.js\":\"5e1a3807c6c47fbc\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasClaim.js\":\"332eb75be56feccd\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasSeatNamespace.js\":\"05b9c0ac447b78cd\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockData.js\":\"7a2302c04cab9841\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockType.js\":\"6944962c4a7f3bd3\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/changeScope.js\":\"e91e9df69deb798a\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/codecs.js\":\"057b5443df3724bd\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/derivedData.js\":\"1f915cd840bff36b\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/errors.js\":\"2b740918354666e4\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/events.js\":\"9f9c10143ee1b26e\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/handle.js\":\"8980ac51b2f871d5\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/index.js\":\"8bd8689e859d9efe\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/mutator.js\":\"fd109a9ee25fe6c5\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/processor.js\":\"c6d8552e30e83430\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/propertySchema.js\":\"45277da324ea106a\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/query.js\":\"5fb842c0eea302a2\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/sameTxProcessor.js\":\"420697151f10c1e0\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/schema.js\":\"8980ac51b2f871d5\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/tx.js\":\"8980ac51b2f871d5\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/typedBlockQuery.js\":\"9867d27925bf49ac\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/user.js\":\"b0bd81af15e1e239\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresetCore.js\":\"587062b2c3950070\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresets.js\":\"0af3108a8b3867c7\",\"/knowledge-medium/pr-preview/pr-507/src/data/attachmentCleanerIOVerb.js\":\"7aa3a7baab29c36f\",\"/knowledge-medium/pr-preview/pr-507/src/data/block.js\":\"d31c1847e1a4398c\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockCache.js\":\"862cdc7f4af2a23b\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockId.js\":\"1099d8322083f15e\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockLiveness.js\":\"ce0710f9c63c68a2\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockMerge.js\":\"9a1742ed6c20c2a0\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockSchema.js\":\"282c7373778a8da2\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypeLookup.js\":\"e8d0c32918bdbdb9\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypes.js\":\"4e2053589a14da15\",\"/knowledge-medium/pr-preview/pr-507/src/data/childrenView.js\":\"8bd3afeadcb25906\",\"/knowledge-medium/pr-preview/pr-507/src/data/clientContext.js\":\"4f7dd5c126d06ccd\",\"/knowledge-medium/pr-preview/pr-507/src/data/dbFileSiblings.js\":\"2023e775ac108789\",\"/knowledge-medium/pr-preview/pr-507/src/data/definitionSeeds.js\":\"a84f1d07005cea07\",\"/knowledge-medium/pr-preview/pr-507/src/data/derivedIds.js\":\"e6ea651735fdf11b\",\"/knowledge-medium/pr-preview/pr-507/src/data/drawnSubtree.js\":\"5ef3128d22ef31bd\",\"/knowledge-medium/pr-preview/pr-507/src/data/facetBridge.js\":\"da0f08178f991c56\",\"/knowledge-medium/pr-preview/pr-507/src/data/facets.js\":\"73d142b51268956e\",\"/knowledge-medium/pr-preview/pr-507/src/data/globalState.js\":\"c624a1e0620563f2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/aliasClaimRederiveProcessor.js\":\"ade3d1b15c9395c3\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/ancestorBatch.js\":\"e258e1f7bbfa577c\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/blockTypeTypeifyProcessor.js\":\"74a5eb5e4774834e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/clientSchema.js\":\"8dcad03f09c87029\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/commitPipeline.js\":\"ecaaa6b93a9313da\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/devAssertions.js\":\"56b62c58ff02bcd8\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/firstSync.js\":\"d5bac5bc7dc17e30\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/freshInitialLoad.js\":\"35981c92c7668099\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/graphBackfillClaim.js\":\"6ff92a86c50a62bd\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/handleStore.js\":\"ea0d9c2c8b3fa101\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/idleMarkerJobs.js\":\"3c355b1947fa3081\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initialDownload.js\":\"1e066b3eeaa7a0fc\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initializeClientDatabase.js\":\"fa8d068ed9be5887\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/jsonCanonical.js\":\"04d641f9741c5750\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelInvalidation.js\":\"a54e5e06d6390b03\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelProcessors.js\":\"221d4563eaac3ac4\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelQueries.js\":\"165ac9485c562248\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/mergeTypeMembershipProcessor.js\":\"c09068e8e11c2521\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/normalizeReferencesProcessor.js\":\"ae8c8e4beaa9225a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/paneInteractionInvalidation.js\":\"31cf4f307823ac28\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/poolInstrumentation.js\":\"9795fc2a773e5712\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/processorRunner.js\":\"3210427ac738ae6a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyCellBackfill.js\":\"4e957f2e4f6dc573\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildMint.js\":\"3d1ab373bf087864\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildrenProcessor.js\":\"4444a9d86d26cf75\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionChangeProcessor.js\":\"402c3e80a351ce21\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionSynthesis.js\":\"7d5eb0f47719a574\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyEditRefusal.js\":\"6964ce508b400218\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyKeyScan.js\":\"508f9796d0d218d5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertySchemaResolution.js\":\"506a6a9bf16f2f55\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyValueEdits.js\":\"8f5d7b6dd3de874a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/raiseProtocol.js\":\"8a3d870ac13a6ef4\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readBatch.js\":\"ca5603fb0fb8f6e4\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readerCatchUp.js\":\"33c78b5ba12f81a0\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/refProjection.js\":\"21b1832d90c3a81a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetLookups.js\":\"402b7b83d12bd3e7\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetProcessor.js\":\"861a37d09ee005ac\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/replayMerge.js\":\"1a159be9040799c6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/sqlBinds.js\":\"e6212c3afa0ce94b\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e82326f3bf84b6b6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/arrivalProcessors.js\":\"cb1a3169f8a49a07\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/invalidate.js\":\"81a6498944ba4765\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/materialize.js\":\"709b7272b81d4ed8\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/observer.js\":\"1b858c3e33d8b883\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/reconcile.js\":\"e85a36fafcc1d12b\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/timingMetrics.js\":\"a72442aa1aff5b38\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/treeQueries.js\":\"c84ee20fe4f37c92\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txEngine.js\":\"76d876e3194a0c70\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txSnapshots.js\":\"3761d74ef31173a0\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/typedBlockQuery.js\":\"f0c4aa1d17798bb5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/undoManager.js\":\"6797ed83c19db3eb\",\"/knowledge-medium/pr-preview/pr-507/src/data/invalidation.js\":\"6cb695839c011420\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelDataExtension.js\":\"7a98e7c4061a549d\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelPage.js\":\"76480c76918364a8\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelValuePresetCores.js\":\"d572fa7aad78dd9f\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbCorruptionSignal.js\":\"48b2fc0d86754e74\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbStorage.js\":\"a3eb5e72ad9b3f3c\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbVfs.js\":\"8964d48af454ae5d\",\"/knowledge-medium/pr-preview/pr-507/src/data/localSchema.js\":\"be531841db0fdfd2\",\"/knowledge-medium/pr-preview/pr-507/src/data/maintenance.js\":\"ebca020885f9c42b\",\"/knowledge-medium/pr-preview/pr-507/src/data/mergeProperties.js\":\"f11fb225ff5a5407\",\"/knowledge-medium/pr-preview/pr-507/src/data/metricsConsoleHook.js\":\"cdb2b729c70c1dbb\",\"/knowledge-medium/pr-preview/pr-507/src/data/migrationsPage.js\":\"e537ef224c959721\",\"/knowledge-medium/pr-preview/pr-507/src/data/mutators.js\":\"1623e9b4c5c88234\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKey.js\":\"0a59236639662a25\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKeyPlacement.js\":\"b14490ecb0be0a4f\",\"/knowledge-medium/pr-preview/pr-507/src/data/outlineSurface.js\":\"34011ef94a1196d3\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingEditorContent.js\":\"98d440ffb4648b25\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingUploadsSql.js\":\"fc9ea8a3b946a0f3\",\"/knowledge-medium/pr-preview/pr-507/src/data/pluginStateExtensions.js\":\"0963d0100dc2a97a\",\"/knowledge-medium/pr-preview/pr-507/src/data/powerSyncLogger.js\":\"8877993fa426128c\",\"/knowledge-medium/pr-preview/pr-507/src/data/projectorRuntime.js\":\"d6a0232cb7aa2268\",\"/knowledge-medium/pr-preview/pr-507/src/data/properties.js\":\"38cbf82bf01f5f2f\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertiesPage.js\":\"54b5bc31814c5d23\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyChildren.js\":\"2fade876c3a91153\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionFanout.js\":\"77e15b1de49420b9\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionMetadata.js\":\"c4a562be6d6e0926\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionRegistry.js\":\"d95fdd28db73f4c9\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDisplayMode.js\":\"6457bbf60cf3710e\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyRowCreation.js\":\"8661e4cd095f290c\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySchemaCreation.js\":\"961a3b9ee9ce9fb5\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySeeds.js\":\"b9dc8df1f96f4ee8\",\"/knowledge-medium/pr-preview/pr-507/src/data/recentsPage.js\":\"71ba9d1fcdf95259\",\"/knowledge-medium/pr-preview/pr-507/src/data/refTargetComparableProperty.js\":\"2889c407415b31e5\",\"/knowledge-medium/pr-preview/pr-507/src/data/referenceBlock.js\":\"bf2cc04ba87fb53f\",\"/knowledge-medium/pr-preview/pr-507/src/data/rejectedUploads.js\":\"93a42aa080fa92fd\",\"/knowledge-medium/pr-preview/pr-507/src/data/releasePowerSyncConnection.js\":\"847c6b8391a33668\",\"/knowledge-medium/pr-preview/pr-507/src/data/repo.js\":\"ea651f376f852016\",\"/knowledge-medium/pr-preview/pr-507/src/data/repoProvider.js\":\"b211240ff40270c8\",\"/knowledge-medium/pr-preview/pr-507/src/data/rowProperty.js\":\"2f2e55a269eb9dfd\",\"/knowledge-medium/pr-preview/pr-507/src/data/searchFilter.js\":\"c01c207f42f24e80\",\"/knowledge-medium/pr-preview/pr-507/src/data/seedIdentityLedger.js\":\"319204b963a7fb26\",\"/knowledge-medium/pr-preview/pr-507/src/data/stateBlocks.js\":\"7cb8b33cb242ee95\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralEditPolicy.js\":\"e242e0fb2774b85a\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralInsert.js\":\"aef98398d48539b1\",\"/knowledge-medium/pr-preview/pr-507/src/data/subtreeDelete.js\":\"d22ee31dd022ee07\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncStreamLock.js\":\"43cbe5362d02985a\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableSqlRecognizer.js\":\"9bc1015f9af7ce9d\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableWriteGuard.js\":\"40e9278ca1bebfb8\",\"/knowledge-medium/pr-preview/pr-507/src/data/targets.js\":\"95534357f0f71942\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeColors.js\":\"6d8ee36a5c2bd23c\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionMetadata.js\":\"d499ec55b4f9db3e\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionRegistry.js\":\"8f9e985659904a29\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeExtraction.js\":\"18df94701f2b26bd\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeInitialValues.js\":\"90c30b80e5199b10\",\"/knowledge-medium/pr-preview/pr-507/src/data/typePropertyGroups.js\":\"843d2903f0d1c796\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeSeeds.js\":\"73d50fe1865f7ad7\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeTagger.js\":\"40e5213a76f84549\",\"/knowledge-medium/pr-preview/pr-507/src/data/typedRecords.js\":\"c96a844d26cce196\",\"/knowledge-medium/pr-preview/pr-507/src/data/typesPage.js\":\"c82068f2865d8eb5\",\"/knowledge-medium/pr-preview/pr-507/src/data/userPrefs.js\":\"c41f2426973be2d9\",\"/knowledge-medium/pr-preview/pr-507/src/data/userSchemasService.js\":\"76e11079d774a158\",\"/knowledge-medium/pr-preview/pr-507/src/data/userTypesService.js\":\"6ba091a2166e5e62\",\"/knowledge-medium/pr-preview/pr-507/src/data/valuePresetRegistry.js\":\"a77c19495e4d5662\",\"/knowledge-medium/pr-preview/pr-507/src/data/visibleChildren.js\":\"f334ca698c1e5383\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceConversion.js\":\"0708919278024afc\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceFirstSync.js\":\"793bd2dfafdce19d\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceIdNamespace.js\":\"2d0afb0b3a604401\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceSchema.js\":\"df50ebca6628620a\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaces.js\":\"45e712ea475d378f\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadLog.js\":\"9885c95c4c3d718f\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-507/src/editor/BlockPasteShellDecorator.js\":\"5f63738852fce9f3\",\"/knowledge-medium/pr-preview/pr-507/src/editor/atTrigger.js\":\"c0f6121e92ba8c96\",\"/knowledge-medium/pr-preview/pr-507/src/editor/autocomplete.js\":\"a7e7b746d7a77030\",\"/knowledge-medium/pr-preview/pr-507/src/editor/codeMirrorExtensions.js\":\"3a32b26ae567384e\",\"/knowledge-medium/pr-preview/pr-507/src/editor/contentFlush.js\":\"cf59935139c1678b\",\"/knowledge-medium/pr-preview/pr-507/src/editor/defaultInteractions.js\":\"5338d0f9a6334dea\",\"/knowledge-medium/pr-preview/pr-507/src/editor/editSettleSignal.js\":\"29aa88d3aaffb3b3\",\"/knowledge-medium/pr-preview/pr-507/src/editor/insertImage.js\":\"0980e367eba00380\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceCompletionRange.js\":\"cc707d30fa5234aa\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceTargetTypes.js\":\"23a5b009a4653cc1\",\"/knowledge-medium/pr-preview/pr-507/src/editor/syntaxContext.js\":\"1fbc0c4e5d8a27d3\",\"/knowledge-medium/pr-preview/pr-507/src/editor/triggerMatch.js\":\"7c340a2fa401725b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/AppRuntimeProvider.js\":\"c2b99ada304c0595\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/BlockFocusShellDecorator.js\":\"982a1f8505df1f6a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/ExtensionRenderBoundary.js\":\"bbc78503d02421cc\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/PanelContentRecovery.js\":\"6d0c4f752b02fc93\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/apiCatalog.js\":\"f9b8f3ced228d99f\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/appRuntimeController.js\":\"c94bbe13c73c5058\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/approveExtensionHere.js\":\"ea13813256fcf9c8\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/armedCutAppMount.js\":\"4c124eac743fd23b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/batchableKeyedStore.js\":\"373e63fd073d6061\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockInteraction.js\":\"c60f1772b722cf8e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockSelectionAction.js\":\"96011d53a1b4f07d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/buildApprovalRecord.js\":\"3f27bf23a574d237\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compileExtensionModule.js\":\"ab4954ce2cf649bb\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compiledModuleCache.js\":\"5f43533116d7d24a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/confirmExtensionApproval.js\":\"357b302dcbe7a2b1\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/continuousGestures.js\":\"00880f11bf85c190\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/core.js\":\"3c81a06eff2c5b52\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/defaultRenderers.js\":\"634ffa4f682b3ce5\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/definitionFanoutAppMount.js\":\"23753c2334d3707d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dialogAppMount.js\":\"660d24ce8e3762a9\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensionSeeds.js\":\"16f7a3ad227968dc\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensions.js\":\"1f49b37f3fee39cd\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/exampleExtensions.js\":\"a35f8fa440a01f05\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionApprovalStatus.js\":\"10741ec47c50d840\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionImportPolicy.js\":\"1f9444f582f43842\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrorToast.js\":\"c37bb96dacb1dac3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrors.js\":\"706d6e7e22f29fbb\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLookup.js\":\"d4ef3c56744b7eca\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionToggles.js\":\"810129bdc7d0c1c1\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionUtilitiesCss.js\":\"15e77455072fab1a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionsUnderReview.js\":\"aab1ad575578121b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/kernelPageDeletionGuard.js\":\"6598bcae9fd76136\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/liveRuntime.js\":\"ab69450a5de3d590\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/normalizeExtensionSource.js\":\"7a879aa302572c35\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/openExtensionsSettings.js\":\"883c99452f4c0bfd\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/overridesCache.js\":\"c6098e12076002ec\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/pluginIds.js\":\"c819122f0ae09b47\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/processorRejectionToast.js\":\"bc1119726dcee881\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeActions.js\":\"1224e655ee6be7f6\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeContext.js\":\"5015c9c580abd7ae\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticAppExtensions.js\":\"9b3096d0c96a29c1\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticDataExtensions.js\":\"336bd67f8696b717\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/toastAppMount.js\":\"9d88789189da2884\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/transpileExtension.js\":\"86d00b485f6fc9bf\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useOverrides.js\":\"a0ea780d7ac2dc8e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useShortcutSurfaceActivations.js\":\"dbebffd4b91c9336\",\"/knowledge-medium/pr-preview/pr-507/src/facets/discoverToggleTree.js\":\"4585ff827dc8fa56\",\"/knowledge-medium/pr-preview/pr-507/src/facets/facet.js\":\"4cbf5ec5ec79e616\",\"/knowledge-medium/pr-preview/pr-507/src/facets/resolveAppRuntime.js\":\"05b464d2c31c3b1b\",\"/knowledge-medium/pr-preview/pr-507/src/facets/runtimeEvents.js\":\"107fcac63fd1b7bc\",\"/knowledge-medium/pr-preview/pr-507/src/facets/togglable.js\":\"f39441771a088082\",\"/knowledge-medium/pr-preview/pr-507/src/facets/variantFacet.js\":\"5bc50b5448ba6ebc\",\"/knowledge-medium/pr-preview/pr-507/src/facets/verbFacet.js\":\"8383227cb470001d\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/block.js\":\"89824b62a0004098\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/focusedChild.js\":\"6eb04e10934e2733\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/propertySchemas.js\":\"299b71692a0e18ce\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/typeRegistry.js\":\"95805ba14315ec97\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAncestorCrumbs.js\":\"ccaab702aaf1231b\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAutocompleteListbox.js\":\"ac72319d1d3640ff\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedSearch.js\":\"1c7444478bb89014\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedValue.js\":\"aa23b6e78f8c5256\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useFacetValue.js\":\"d8ec809c9648b363\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsFocalRender.js\":\"11ba9f01ce22da26\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsReadOnly.js\":\"d6844e6a334d6f34\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMaterializeBacklog.js\":\"1418dc4204de5cca\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMinuteClock.js\":\"fd2d89f16ba9ef85\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePanelLayoutProjection.js\":\"575162065e33eb2e\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePendingInvitations.js\":\"d8d83af86848d6a6\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRendererRegistry.js\":\"b851d744c509263f\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRetainedFieldRows.js\":\"ae277586c510c5f1\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useWorkspaces.js\":\"85a617939c296ea5\",\"/knowledge-medium/pr-preview/pr-507/src/lib/utils.js\":\"9ded6355a1bb18be\",\"/knowledge-medium/pr-preview/pr-507/src/main.js\":\"e48e53f96e28a01e\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/MarkdownImage.js\":\"1be890dd352506e2\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/blockSeparators.js\":\"c1ee14258299dae8\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/context.js\":\"ff8e2d63ebcb2224\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/defaultMarkdownExtension.js\":\"348813f1bdb385b0\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/extensions.js\":\"7a6f98dde9e9d98b\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/renderMarkdownHtml.js\":\"60494d898cd966bd\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceLines.js\":\"edd7b994cafa13c4\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceSpan.js\":\"73196f386534135a\",\"/knowledge-medium/pr-preview/pr-507/src/minimal-editor.js\":\"602c33466f01f47d\",\"/knowledge-medium/pr-preview/pr-507/src/paste/armedCut.js\":\"c44ca4390cb6df6f\",\"/knowledge-medium/pr-preview/pr-507/src/paste/captureMediaVerb.js\":\"17679ade2380a9bb\",\"/knowledge-medium/pr-preview/pr-507/src/paste/clipboard.js\":\"9888f26c28e05c91\",\"/knowledge-medium/pr-preview/pr-507/src/paste/decision.js\":\"72904c2626a78d15\",\"/knowledge-medium/pr-preview/pr-507/src/paste/operations.js\":\"9b968aa0ddb36960\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/AccountHeaderItem.js\":\"c944d8596e3a0875\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/index.js\":\"2bcecf8f7f25416e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"e6fa165b2ff0217d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askAgent.js\":\"cacc79deedbe030d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askedStore.js\":\"afcad98d573b1d2b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"b6476e60a3296e46\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/chipState.js\":\"29a9e05e88af3bdd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/dataExtension.js\":\"1764a4cf25fcb31a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/index.js\":\"7b5a96bae76eb7b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"b35b50585c140e18\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/retryAgent.js\":\"45fbb2a48c42e1e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/schema.js\":\"64c18cf33361a030\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0d1016c58d654685\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a3651f40d5d45528\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/addMedia.js\":\"f4ee63ae3ca17897\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/backlinks.js\":\"cb9f591f1003d039\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/block.js\":\"7977966b3d1dc88c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/context.js\":\"feb64f9ebd474bf7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/displayIds.js\":\"3fd33770730d25b7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/index.js\":\"7bd195b3405d9ebc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/outline.js\":\"3f6f4d08dad3789e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/properties.js\":\"57802ea42fb026f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/refs.js\":\"72547655dcc83c94\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"7d47126d25075baa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/search.js\":\"fc46ce81655808a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/shared.js\":\"ac471e8fadbb5afb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"006f2a90c869f2d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/text.js\":\"9b9c92aa0eeec139\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentWrites.js\":\"a8846ab0917f8b38\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/authoringCatalog.js\":\"c1c2c2ef7236fe8c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/blockRefTargets.js\":\"872e909caf7388e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridge.js\":\"27ee40b7c2d8e44b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridgeLoop.js\":\"cb560a4ac31d5bd9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/changeHistory.js\":\"4e0cbe813cb3e635\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commands.js\":\"fec3d42c0831f8ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commentsCommands.js\":\"0f6a614dce8aab55\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataExtension.js\":\"0b1c01d678c543a7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataModelGuide.js\":\"c87db93ebd43894a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dayPropertyInputs.js\":\"3efd7d4791d31677\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/describeRuntime.js\":\"8d22c87df3205098\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/extensionLint.js\":\"803783d6088e2964\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/grainAudit.js\":\"b6290da0e5492949\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/healthCommand.js\":\"c18f7fe9df8cdd9b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/index.js\":\"f0ce0ffbdd48b565\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/presetIdentity.js\":\"4a0a05f3e95ef5a4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"126b130c40379cf1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/readMedia.js\":\"ea12db721c9ceed1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/schema.js\":\"4ab7d22708444667\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/serialization.js\":\"d35691c92ad2b452\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/targets.js\":\"9f60b81c5f04dac4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/tokens.js\":\"c3ac7daf66a49e19\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/watchEvents.js\":\"a527b8af33e507b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/workspaceGuard.js\":\"f67db02868a41669\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/writeCommands.js\":\"5e52c9d017a90fb5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/AliasCollisionToast.js\":\"bc0e9c9de7389b88\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/DuplicateNameBanner.js\":\"692b1d8a2dc540c0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/collisionMerge.js\":\"6419b3268016c49f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/dataExtension.js\":\"53d8f3a6b75eba04\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/index.js\":\"af33c5612ac99daf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/mergeCollisionAction.js\":\"78954176901b6c73\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/pageStyling.js\":\"3323294360a30e28\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/rejectionToast.js\":\"751e94eed729bd0a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/syncProcessor.js\":\"af4e2c625d797be0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/actions.js\":\"d82c356f147666a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/addComment.js\":\"91fe6cf303fa5fcb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchor.js\":\"892a2db320425cdc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchorState.js\":\"b671793c2478075a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentCard.js\":\"e1b6c68ef97fef21\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentLinks.js\":\"6007fed269bacb78\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentMoveActions.js\":\"c0b822fa25fa74f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentTargetPicker.js\":\"0135e94b4246f662\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/confirmThreadDeletion.js\":\"fc74d8cb0afcab16\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/container.js\":\"c4cc3cc7b9b76442\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/dataExtension.js\":\"5173d5d804700796\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/deleteComment.js\":\"533212f0764bcd47\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/highlights.js\":\"bd311fa6f1eccee7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/index.js\":\"439695309a39035a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/linkedCommentsPill.js\":\"5bfed061fc380e71\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/margin.js\":\"d099a480d163cfff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginAnchorLinks.js\":\"c67c5df0f3a2c9d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginSchema.js\":\"91c0de46607743af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/newComment.js\":\"fa9286133f2d3c1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/placement.js\":\"61e0e65dea8dba78\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/queries.js\":\"fdad093e2cbb938c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotePosition.js\":\"29605d97eb742b60\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedIn.js\":\"d1cd0ec34cc72bdb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedRange.js\":\"599a44e32bcfe26c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/rangeRefs.js\":\"41901d71d97c55e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readHighlights.js\":\"8ed495c3f6511753\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelection.js\":\"14aa1ed399bd8925\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelectionUi.js\":\"eb3c5f3a703764a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/reanchor.js\":\"b910cd20c7874ed8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/schema.js\":\"c4443db7110596d4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scope.js\":\"8b3314d10edad551\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scopeThreads.js\":\"d121eb92feb4d05e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/splitRetarget.js\":\"6cf29da7d65e8e70\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestionCard.js\":\"38527ce8c9013eb9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestions.js\":\"7c01b5d73fac259c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaries.js\":\"ff64bf4ac10fc3ed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaryBatch.js\":\"1225507386bdb58f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/surface.js\":\"8e298c035bc5c7a8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threadNavigation.js\":\"e8f91bc25f403b43\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threads.js\":\"f9b5e79a65c89d53\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/ui.js\":\"dd5153efe63ba3ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/uiStore.js\":\"6b7b69b923dbe541\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/appIntents.js\":\"c77ab73df2c6eae9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/confirmSharedContent.js\":\"7ffe3e241a47be54\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/index.js\":\"047fbc73e3ce2f29\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/index.js\":\"e4956c7d32b1d8ff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/status.js\":\"07d5a20916a203d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"c368ae5ed144f44a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaBlockRenderer.js\":\"70cc22b896407686\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaDownLaneReplicator.js\":\"41d1c3eeabf182e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaUploadReconciler.js\":\"5044941737618991\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetDownLane.js\":\"9a76d4c003afe71e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetResolver.js\":\"07c2903b9c91f2d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetUpload.js\":\"28929662712968d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/attachmentCleanerIO.js\":\"407f02c3851f0128\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a23a40a0a243a100\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/blobStore.js\":\"5088f921f11299bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/browserMedia.js\":\"ec9ee41785755040\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/byteStore.js\":\"5da407f029c95e45\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanerIO.js\":\"7fe12f5355733859\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanupAttachments.js\":\"966b0a962d2ebce0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/dataExtension.js\":\"9a41ade85cc28792\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/downLane.js\":\"9e86f0a48706c95e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/index.js\":\"284d76074f99a34d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/insertImageContribution.js\":\"b0e457f259f60e65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneArming.js\":\"79e927a811656b1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneLock.js\":\"0b6e06272a52a77b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaBlock.js\":\"434c7db4460b29d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaCapture.js\":\"a40239c68839e4ed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaLanes.js\":\"5a4fa90eb9430eb2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewers.js\":\"e92bf7a84e9d23e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewersFacet.js\":\"b4f494703e03efb6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/pasteCapture.js\":\"4d2af7cdb2911b6f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/resolver.js\":\"7610986af52a7f29\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/retryUploadsAction.js\":\"3a13edbebe1d82e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/storagePaths.js\":\"e0830e7d9a9d8e9c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadDrain.js\":\"0348e9d479c8ee95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadLaneStatus.js\":\"41c24f311f8961f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadReconcile.js\":\"63414c6f55823a88\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadRecovery.js\":\"e993c8397f64fa0e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadStore.js\":\"922d56ae0f9edac2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/useAssetObjectUrl.js\":\"5588e0be39337a9c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"4f34b070b16dc71b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f4c186146217aa57\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/facet.js\":\"552a02dc7f957113\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/index.js\":\"57439330c966c75a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/prop.js\":\"8cb75d3ce467a495\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinkFilters.js\":\"9e0ea03c77a6230e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"03f6538b863ee9ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BlockEntry.js\":\"7ab8b1e6b83d3994\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/LinkedReferences.js\":\"3a86204b7133cc26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"56e99c532ec6bdfc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dailyNoteDefaults.js\":\"402ba877c8e97635\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dataExtension.js\":\"3ed341160493acfe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/edgeExclusions.js\":\"f4238c8e77409b6e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/filterProperty.js\":\"14c42f8ac69cf94c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/index.js\":\"7d6d6efe40beb4f8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"a644b50a6450fb3a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/applies.js\":\"df4040019ef39743\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/countQuery.js\":\"96aef3e1af43d63a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/expansionStore.js\":\"4eb82505b736b76e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/index.js\":\"c4d131c704080f0b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7ed8fe513f951e3d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/presentationInvalidation.js\":\"525aee0d0663681e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyEditorOverride.js\":\"684d725df058d7cc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyFilter.js\":\"d38d62bb8a6c18a8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/query.js\":\"7c4fb812196edfec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/resolveFilter.js\":\"4bd4e5eb4232c6be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sourceBatch.js\":\"3218733a0febaa82\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sources.js\":\"cc1abaee6e9e057b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useBacklinks.js\":\"221f41b809f8e746\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0acdd89c8b94f1ea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayCelebration.js\":\"d408e753fe26de71\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayOverlay.js\":\"078f99a6fe3f963e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/gate.js\":\"febe46139b8de231\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/index.js\":\"a9dd022ec67b004f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/wolfTheme.js\":\"afd3948e2600563f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/BlockDragLayer.js\":\"8994992181f05786\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dragController.js\":\"479c43040ce48afc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dropTarget.js\":\"19081d643b6af70f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/index.js\":\"b50ce6fb3e4717da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/projection.js\":\"86a5bebf3f0a7422\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/BlockMetaCard.js\":\"8808ae76f7db69fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/index.js\":\"6566477e2e426ce2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/AddTagDialog.js\":\"f1e5f9fd45816e6f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"358733ac40cdb49a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/TagNameIssueHint.js\":\"80cecb2aa2b2603b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/addTagAction.js\":\"a4808e1f3a575ebd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/appendTag.js\":\"0efc7dc0297f1217\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/config.js\":\"8f85498bb7bfc145\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/dataExtension.js\":\"5200ecb6175a2974\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/index.js\":\"0f70df76609ad49f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/propertyEditorOverride.js\":\"08e241ff09dc9a64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f4f8635e1f0528a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"f70137726848981c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ae80843191263dc9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"aee08d82936d1f83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"fb14c3d84505442b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/index.js\":\"760a19453fb19a4e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"b05ab6c68f5d67dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/CharacterCountItem.js\":\"231098a9db39e6b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/ProfilePropertyEditor.js\":\"50a39d20ad7019c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/actions.js\":\"6a1349e1fd9d4172\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/blockType.js\":\"8a74f3e640d207df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/charCount.js\":\"2a0e1e0cf3d960ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/dataExtension.js\":\"0e507c8483ab8eec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/index.js\":\"05f08a78ca925dc7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/profiles.js\":\"a5995d0707a2cb69\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/properties.js\":\"11ea21c0367023c1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/subtree.js\":\"46594728b309e1ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/textCounts.js\":\"e1971ae216fce277\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/colemak-keybindings/index.js\":\"54db3e1f050ba757\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/CommandPalette.js\":\"d6e769b21a3265b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/HeaderItem.js\":\"584c2b97874f6c7e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/context.js\":\"296c66c3e4ab0796\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/index.js\":\"95e9be4583e959f0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/selection.js\":\"1f3a2be26997238a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/toggleStore.js\":\"5a7308a9880d2585\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/useCommandPaletteActions.js\":\"716466177f399e03\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ContributorBadges.js\":\"e8923cf88367fb41\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ProfilePicture.js\":\"7a7050294beba85e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/author.js\":\"306da1f3f327b5da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/codeMirrorExtensions.js\":\"5c6da660ac86c47f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/dataExtension.js\":\"812000f32622243a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/index.js\":\"a6744d5b0fee027f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/mentionAutocomplete.js\":\"0b0a85ee39b7961e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/processor.js\":\"d6fcfec4d44e58ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/profiles.js\":\"40cecf1ab8c8288b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/queries.js\":\"236b49c32f3ec0b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/schema.js\":\"ad05563c05318131\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/useCommentAuthor.js\":\"68b39b3631cbfbe5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"9f451d3a63afb90a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/followOrigin.js\":\"3080dc1e6d389b1b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/index.js\":\"36647ceeb5336caf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"bd0f7ed012b381a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"9c9c260e2b66a4eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/CalendarGrid.js\":\"a87170f1542535b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DailyNotePicker.js\":\"1bf67f0cb434e9af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f5f419560e1cb6d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateNavDecorator.js\":\"f6cffd3f8b76bb46\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateScrubOverlay.js\":\"8ed99e96480de308\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayPropertyControl.js\":\"6a5bb8d1874f0576\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayValueReferenceControl.js\":\"d841c388dd777a9d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/HeaderItem.js\":\"28309926553747f3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/ReschedulePicker.js\":\"70760061cdd76315\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/SpreadDatesDialog.js\":\"966365772b2869f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/actions.js\":\"dce251c0359fb1cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/blockDateAdapter.js\":\"bf28986dd6aff33c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/calendar.js\":\"04503d5f12c8f122\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dailyNotes.js\":\"c9a5ff0a66b5cb8a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dataExtension.js\":\"a2cec8ec27e573c0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubActions.js\":\"8e23f984e9514da5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGesture.js\":\"d1f17fbdfa9a9e8b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGestureActions.js\":\"78afc31ccfee5770\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ad52bd80acaed005\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayProperty.js\":\"a8b46b5bffc95cf5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"abf3781b464d316d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/deletionGuard.js\":\"c91937e520998c59\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dueQuery.js\":\"a15c87c2768740bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/index.js\":\"64db9dd25f89974e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/landing.js\":\"4f1381bddd7ba926\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/localSchema.js\":\"6dc7eb83d2baffa3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/referenceDateAdapter.js\":\"902836bb8555e2c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/rescheduleAction.js\":\"eea48d96354818ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/schema.js\":\"6fd8319d685b54bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadBlockDates.js\":\"8226e84584b6dbac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadDatesAction.js\":\"dedb49b11e29b643\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/today.js\":\"f733234904a96de1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"44591465964fc58f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"639017ef40b4a1e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/audit.js\":\"b2c9760a0a1526fd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditAction.js\":\"e5c90aedb96b84d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditRanges.js\":\"ed39110e13910c1e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/diagnosticsSource.js\":\"774959b670b734b7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/divergenceScan.js\":\"e0a227f1176a7722\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/index.js\":\"b4ce7fb7638a7008\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/propertyChildrenChecks.js\":\"131906df4fe06d91\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/referencesMirror.js\":\"206c3a5a0ed3e39e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/rowJson.js\":\"2d58c39cf70cc316\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/schedule.js\":\"71cad69bba15bfc0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/store.js\":\"ec97941a53451575\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/action.js\":\"bb4185f0c188ee9c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/index.js\":\"a695fba701f2e5e8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/plugin.js\":\"6cffcb6c28954c34\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b98c836af6cdd091\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/actions.js\":\"aafa9a637555416f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/changeMarker.js\":\"1bc8833a65fe7e52\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/diagnostics.js\":\"ebe7b1cc1056c0e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/fileSystemAccess.js\":\"5d5623fc8afe75c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/filenames.js\":\"7d654e2ead426fc6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/index.js\":\"d1450c956782faa0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/mirror.js\":\"10b9628351048065\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runLock.js\":\"80c10d661e97f02a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runtimeHealth.js\":\"15ffdc5439f23fc2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/schedule.js\":\"477f209d5078d18d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/store.js\":\"2fc555e510ecb508\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/index.js\":\"d9944e78c6428a5a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/themes.js\":\"4c63e64061aaf696\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/facet.js\":\"49d9c6eda4a94ee0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/useDiagnostics.js\":\"460a2870bc13fac9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/dismissals.js\":\"0933b4d699f9a901\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/index.js\":\"9a6986ab80fba283\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/status.js\":\"ee0231eb816645c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/store.js\":\"8dbf2d190c4f0055\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c14f47d217b497c1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsSettings.js\":\"cdd8be4e2e84fdd2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/actions.js\":\"8a91f658ca5759de\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/config.js\":\"27a037c42a2bb16c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/dataExtension.js\":\"9872e4b896b3192f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/effect.js\":\"cdf35674b703d063\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/index.js\":\"4d36584026a67afc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/propertyEditorOverride.js\":\"142646866bb0178b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/useToggleTree.js\":\"abbccbd05bc0ff3f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/ExtractTypeDialog.js\":\"88614303a40ddcc6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"d5b5ad568ebedf42\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/PropertyShapePicker.js\":\"0d1b63a859c18518\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/action.js\":\"b4bf4d30feccc606\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/index.js\":\"65d79581ed0bd156\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/FindReplaceDialog.js\":\"d9ac7bb318c78e97\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/HeaderItem.js\":\"f423c1bbdd0623d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/dataExtension.js\":\"5775ba93a560c90f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/index.js\":\"4dd7003182913b3a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/search.js\":\"19e8f693bc751c93\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/toggleStore.js\":\"20cb1512b1faab69\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/LocationPropertyEditor.js\":\"07f3137898fedfde\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/MapView.js\":\"40cb6f898582572e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/blockTypes.js\":\"d4a41204a3dd041f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/codeMirrorExtensions.js\":\"420adb9382146d7f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/createOrFindPlace.js\":\"0a0447d98ee859d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/currentLocation.js\":\"d7542be31beb3e7c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/dataExtension.js\":\"6531d2b18c76ded0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/geoContentDecorator.js\":\"810e9434d528740c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/googlePlacesClient.js\":\"173f93ca24885c9e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/index.js\":\"5bb1489ac3c85794\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/locationsPage.js\":\"8e45bbe4319c44b6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/mapViewport.js\":\"503cfd02845a84f5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/pickCurrentLocation.js\":\"ddf1a67dceb2012a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeAutocomplete.js\":\"352b2bbc1f1a1b8b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeNameCollision.js\":\"971526f8cc7244c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/properties.js\":\"1f28884a8e99dee6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/propertyEditorOverrides.js\":\"03205dc9d3d40ede\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/query.js\":\"0e2098b7d26d221a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/usePlaceSearch.js\":\"f2ef1035f22cb4a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"1bdceb1709c713de\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"0f88cb1612857f37\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"56b17dc5db10d079\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/config.js\":\"f0ba672129202ef5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/dataExtension.js\":\"a09d33d7684bfcf5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/facet.js\":\"bdb3e7c8f46c4430\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/grouping.js\":\"900c9ae1cdb85559\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/index.js\":\"18b54f150eda6162\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"b6863124ea6313d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/query.js\":\"55b91b029a99322e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/resolveConfig.js\":\"60a0789ddc28970d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"606ed2a2c381845f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"368c2f379431ffdf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlDocumentContent.js\":\"8cab8445089a83e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlFrame.js\":\"ec0177119bf16c6c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/actions.js\":\"e136b1556d629a74\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/blockType.js\":\"ff0bd247b3e25c7e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/confirmRunScripts.js\":\"4d38fcec03b3f4ad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/dataExtension.js\":\"ed099ee39649deeb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameAnnotations.js\":\"c8cce450b44164c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameDocument.js\":\"b9912f0799e5a7ad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameTheme.js\":\"84dc83f07818b01e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/index.js\":\"8f8cfcea77a1b9d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/scriptConsent.js\":\"7ddfcc9bf73c2604\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/sourceMap.js\":\"09f0d0cf3854a9a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/useDocumentScripts.js\":\"19236dee395a995d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/index.js\":\"54f444fee58d54e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/record.js\":\"fcd6e52cb545d8df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/recordStore.js\":\"a7bd5f4ca147e053\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/responsiveness.js\":\"326d7a28f0376297\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/schedule.js\":\"10c48b9b12720606\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/sessionContext.js\":\"f561e954ba6eb545\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"7381cea341253515\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"81deffc438ff898d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/actions.js\":\"ff2dd40f80d167a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/config.js\":\"4281e425fefd62b7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/dataExtension.js\":\"9e4759820876a68f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/effect.js\":\"5be10ef518d69f7a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/index.js\":\"f4c083ac041d58e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/keyCapture.js\":\"74995622b5199085\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/overrideStore.js\":\"e36ae8c0864fb734\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d94f7875f9f1654d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/HeaderItem.js\":\"05c27300652ca97d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/LeftSidebar.js\":\"ca031ffc7dc16dd1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/actions.js\":\"04f0080937412a0b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/facet.js\":\"77e9c66411c1a986\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/index.js\":\"bd4d3fcf844e83a6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/shortcuts.js\":\"35eee65b07dcaad1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/toggleStore.js\":\"4fb0499759084e9a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/MergePicker.js\":\"35d730deeb169a14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/index.js\":\"02ca525071ff309a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/mergeAction.js\":\"cd33ccf258d33967\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/strategy.js\":\"9a918d98788c3e78\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/Button.js\":\"06613b2ef04348aa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7df7c86acf9ab553\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/defaultItems.js\":\"8fadd408fce4b7ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/facet.js\":\"987140c1d6936226\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/index.js\":\"aadddd182926781b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"0bc8b3c1f6f3664e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/actions.js\":\"bf16068ae3816aa7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"dec9f10980baf00c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/facet.js\":\"92a2c0401a570931\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/index.js\":\"7b0fa6a88590170a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b7537fc34387c121\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/blockSubtreeMembership.js\":\"95f5a1b2fa93fa3b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/contextMenuItem.js\":\"d5a992f8d0b25ba2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/index.js\":\"33ac0511c2ddfdd1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveAction.js\":\"8f9b34f19c0b624f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveBlocks.js\":\"75e964db8b81aa48\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/selectionAfterMove.js\":\"984fb89bf4f0442d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/TutorialBanner.js\":\"658c340b1df02738\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/action.js\":\"91f617dd85871053\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/bannerDismissal.js\":\"876680e7f6498440\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/documents/cheatSheet.js\":\"0770a01fdb7d894b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/index.js\":\"d22d262710bd06cd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/keys.js\":\"1c3ea390c8e4f01b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/landing.js\":\"b813f42c42f76cd7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/outline.js\":\"5c5674d8d871ad64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/seed.js\":\"1ec76041d495ed9e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6cb86ac66b027052\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/analyze.js\":\"70ab198a2d3b1d19\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/diagnosticsSource.js\":\"8df016af2b1bddbe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/index.js\":\"a9e38f47b12cc6e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/load.js\":\"5bc306a27cc644b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/monitorRun.js\":\"a8b40de49bb3f893\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/schedule.js\":\"a653ec3e829afa2c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/series.js\":\"454f46287d11aefa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/store.js\":\"de517e6221e0a4e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/trendAction.js\":\"56986bb10da5609d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/verdict.js\":\"61ee6d5123166f5a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/clickToEditAction.js\":\"a10c43c7cb3148b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/index.js\":\"575661a4a8047440\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/interactions.js\":\"42e335332bd3a887\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a75c91e87ceb8073\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGate.js\":\"fa904c70c7830b2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGateDialog.js\":\"bafc44606b3b6564\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/action.js\":\"1183f86507d5abb7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/index.js\":\"85aa14f82ee8c787\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/localRunMessage.js\":\"305005b1a124aea3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/plugin.js\":\"998935230cfc997d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/progressReport.js\":\"828c06b4674ca55d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/sweepProgress.js\":\"660e889a4e8d0e6b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/FieldRowRenderer.js\":\"19e14275834c39cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/ValueRowRenderer.js\":\"220809ca7db1d629\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/actions.js\":\"3a00cf68a1aea973\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/autocomplete.js\":\"a38c17d7e739a897\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/fieldRow.js\":\"e538ae8afc4a6d8b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/index.js\":\"82f917072e3752c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/referenceWarning.js\":\"ae9064f64bd328d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueAutocomplete.js\":\"2b6130b5f9f465c2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueSchema.js\":\"04ee3f73d7cd8926\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/HeaderItem.js\":\"5571d494256e1042\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/QuickFind.js\":\"92e42803a9230136\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/index.js\":\"d82c7e4b2f453fa2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/recents.js\":\"ac9eba126f7ce9dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/resultItems.js\":\"8933cd11e113d742\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/selection.js\":\"25cbbe11c2c01696\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/toggleStore.js\":\"d12584f4f85e17d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/HeaderItem.js\":\"d612b57e7d08c688\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/RecentsPageBlockRenderer.js\":\"99a45bcb5094f677\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/grouping.js\":\"74cec99b7b936e5e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/index.js\":\"62b77b4c55e96bc2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/target.js\":\"0d18af0aa31ec8dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/codeMirrorExtensions.js\":\"bf4e1734ca1baa3a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/contentPrefill.js\":\"7431af740c10ed72\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/dataExtension.js\":\"49e246b752c19300\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/index.js\":\"b49d1a2fdce0408d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"0492e35fac260988\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/invalidation.js\":\"6c2d074d8c828131\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/localSchema.js\":\"0d66f0f5bf57cee1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/index.js\":\"372545faf66d7c1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"632b143cadd5417f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/index.js\":\"bb2dac378ddba684\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/referenceNode.js\":\"90b7db90d00f4957\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e6ab6e9a7c48824a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c97613db7f11b26e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/index.js\":\"9bb22ae9734c781e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"50bbd46b456af23c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"c0cc154f98d3efb2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/mergeRetargetProcessor.js\":\"23cb162d47ff6d20\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/parseFence.js\":\"658572955600c052\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceParser.js\":\"71b9306541c6009d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceProjection.js\":\"867fbfb6bcf0c220\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referencesProcessor.js\":\"c99770353f07f4b0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/renameProcessor.js\":\"7c78a6ee5c33209a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/spanReplacement.js\":\"e987c674951d050c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/htmlToOutline.js\":\"03f1a3122f746260\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/index.js\":\"179083c4b27ab6e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ae07aac7f8dafcc3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/pasteDecision.js\":\"a791c8d0ad1eb64d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/action.js\":\"66c66387f5c8c63e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/blockIds.js\":\"1539089931484302\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/content.js\":\"07457857ea6f713b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/effect.js\":\"ebc861922f07df33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/ids.js\":\"4c24dc195b0a2728\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/import.js\":\"e56f3cc60e578674\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/index.js\":\"b9ee57184d8a5f90\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plan.js\":\"bf1ba902a362370e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plugin.js\":\"c10115145dc0aaa6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/promotion.js\":\"843e40d065c4fd57\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/properties.js\":\"851251dfa81881d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/references.js\":\"0528ddf5282f53bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/report.js\":\"b3a4d73adc2f6cdf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/roamMemo.js\":\"1891ccb684a3466f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/runtime.js\":\"ba7580afc04c478c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/schemaReconciliation.js\":\"b3059cb20c50e9a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/srsMarkers.js\":\"fcb5cc69fb9eb824\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/todo.js\":\"2c4209c781b8cc27\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/typeCandidates.js\":\"891401c1c7cc7e81\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/types.js\":\"8ec15c9e8763e0d4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/index.js\":\"3481da691ce0badb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/store.js\":\"ea123199fe48f712\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/HeaderItem.js\":\"51ccb8ff2bb97761\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"a06b0d22b6c51b21\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/index.js\":\"924830783b494a3a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/model.js\":\"3589f2238058c956\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/toggleStore.js\":\"8a9aa0b9656992a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/useKeyInspector.js\":\"30e42b5d961adecd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"98ded98767ef1228\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/ShellDecorator.js\":\"7946b9e5d524ff69\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/actions.js\":\"70a32488b9d7533a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/exclusionsFacet.js\":\"23cf24ae599f38a7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/index.js\":\"1dbbe256f1e3610f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/shell.js\":\"fda62c5dc5dc3331\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/surface.js\":\"7714d2f6c9b61b83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/walker.js\":\"cf8fe3937bf01b49\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a416dc0a0162e20b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/dataExtension.js\":\"e4f245b936fc967b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/index.js\":\"4ed0bf51ae079f12\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/indicator.js\":\"0e0ed737d141a184\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/moveSrsState.js\":\"4db724ec29e42c88\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"88ea6480f63e32ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/scheduler.js\":\"b16349eccc7bce3d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/schema.js\":\"fafce9b1b0be622d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"3120f47601ab174e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsClipboard.js\":\"050c78574bc0d084\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b9bd5dbace8bc4ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0db72251965bf270\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DeckPicker.js\":\"56eb7a6b28f64660\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewControls.js\":\"fa1e3d70a6409456\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d70f63027b3f9683\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewSession.js\":\"564de6c24ade822d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/actions.js\":\"5166a29bbb7a7401\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/archive.js\":\"0343ae4d2280e67f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dataExtension.js\":\"d994fb629e32b423\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/deck.js\":\"95ddea7995fde4b0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dueQuery.js\":\"f99b872f49d561b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/gradeDecision.js\":\"8d4283ab318db5c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/index.js\":\"2e4b37b10d0fadbc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/keyHints.js\":\"5497640a0478e57a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewCardLayout.js\":\"8479fd5d788ea790\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewProgress.js\":\"96d63aac63cfd1c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/schema.js\":\"4640ed7334a3d56d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/useDueCards.js\":\"e6b6f82ea977dbad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/index.js\":\"fdd7546e57eda2c2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/record.js\":\"d34d2f4ec0b28034\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/index.js\":\"0af7a6e13f53e575\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/persistenceStatus.js\":\"7f760dbd6391fc64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/requestAction.js\":\"fbce3f0277873976\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/TypeChipsDecorator.js\":\"8e7bda5bbb03c31a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/codeMirrorExtensions.js\":\"da37e1fe4bcac96f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/index.js\":\"df10c37541b66387\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/typeAutocomplete.js\":\"dda95653ca174df8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"eceec6adc6f4dcf2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/actions.js\":\"c916b54cee9d9e07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/anchor.js\":\"2e57e9767523d6eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/events.js\":\"993de2a34bc6d013\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/gestureActions.js\":\"9970109e48938330\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/index.js\":\"3beba9fa5e96d904\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"cd7f1ac8530bc104\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/collect.js\":\"32ab00e33644146b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/index.js\":\"27a060c93d0dfc76\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/record.js\":\"4f79d047be2b59da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/RejectionDialog.js\":\"a0c296ed9c3b4be2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/SystemStatusHeaderItem.js\":\"61e0cf803ce0df77\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/index.js\":\"9fdec389a6286d4f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/model.js\":\"5a5c7e2385ae54b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/queueCounts.js\":\"11ef40863a84ce5e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rejectedHelpers.js\":\"3da534f4fe1d9305\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rematerializeAction.js\":\"878a63c9a942998d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/useHysteresis.js\":\"03104d9f9f52a36a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/ColumnHeaders.js\":\"d1578d5ee5418412\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/QueryUi.js\":\"e6671e87c4eb5688\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/TableLayout.js\":\"708b7d333e29898e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/actions.js\":\"d52dfe297b0d2078\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/cellEdits.js\":\"81c8855884315f4e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/childrenViews.js\":\"f71960890845dfd7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/columns.js\":\"af64fe54a421dda2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/controller.js\":\"60d5aa01cde3774f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/convert.js\":\"065c789f84877da1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/dataExtension.js\":\"0fa9f226bada4e8d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/index.js\":\"3f4bfe40c7437471\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/keys.js\":\"827d3a16782f5bd7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/model.js\":\"3ab675292ab38685\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/QueryText.js\":\"7f42f5b85d4ae442\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/backfill.js\":\"65d7c5bcc58186dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/completion.js\":\"41bc9a583c4f224a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/format.js\":\"2183b7fd5151d5eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/parse.js\":\"88b78ebbd844854e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/queryValue.js\":\"233475bf1abdd714\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/registrations.js\":\"e027d2380a42a2a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/source.js\":\"f75739c777e4ebbe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/registry.js\":\"24bda5492bc6aabd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowGutter.js\":\"50346416d262af40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowVerbs.js\":\"3a566172a43b6813\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/schema.js\":\"712b538d745e88bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/sort.js\":\"8cf82b7c8b72715a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/effect.js\":\"d592e45bee4cbb2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/index.js\":\"9159168497667fce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/theme.js\":\"810de90c124021ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/actions.js\":\"8c1d23b386f902db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/dataExtension.js\":\"2f073f89282d061f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/index.js\":\"bceaf8babda698eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/schema.js\":\"3ae49382cbd265a7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0f4984c507b58b16\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/actions.js\":\"c5650eeb2e44d52b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/defaultItems.js\":\"da8d2f23dd465f91\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/facet.js\":\"ff5dc5c403ce0df6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/holdRecognizer.js\":\"807cc9480f784a0c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/index.js\":\"573a0f09fc41f2d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/UpdateIndicator.js\":\"680f40b7f7c721a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/index.js\":\"5343d288af41eaa2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/loadTimes.js\":\"9a0063180809a4a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoNotesRenderer.js\":\"5c3af6c671e4c817\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoPlayerRenderer.js\":\"65776cf14ea67e77\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoTimeStamp.js\":\"63ef683198874eed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/actions.js\":\"444410144ff9210f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/index.js\":\"e1d52a26fe251363\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/markdown.js\":\"0b95adc807c122be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/notes.js\":\"3e51d2d109bcd75e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/registry.js\":\"d06b81246ca25a02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/remark-timestamps.js\":\"4416541325ac66a4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/view.js\":\"5e6b7c760af76646\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/LinkHints.js\":\"03d85280a2a40e04\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/index.js\":\"292f34762db37840\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/model.js\":\"4e5327af43238705\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/settings.js\":\"d75cfa99f7c79493\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/actions.js\":\"bca8815f134ee8e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/index.js\":\"6dd18dbfd909c0f2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/interactions.js\":\"65f381d056f536df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/workspace-header/index.js\":\"c4e0a01b09f3e89a\",\"/knowledge-medium/pr-preview/pr-507/src/registerServiceWorker.js\":\"0292827b4136d58b\",\"/knowledge-medium/pr-preview/pr-507/src/requestPersistentStorage.js\":\"d7a071ed0591cd1e\",\"/knowledge-medium/pr-preview/pr-507/src/services/authRequestDeadline.js\":\"eb1f4582f1675ccd\",\"/knowledge-medium/pr-preview/pr-507/src/services/authStorage.js\":\"5d8ac909dcefd7d1\",\"/knowledge-medium/pr-preview/pr-507/src/services/powersync.js\":\"61a23060ed035662\",\"/knowledge-medium/pr-preview/pr-507/src/services/supabase.js\":\"8cd2a621527fed85\",\"/knowledge-medium/pr-preview/pr-507/src/services/uploadErrorClassifier.js\":\"7491c7bcedd9891a\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/ActiveContexts.js\":\"9e146d4267f85378\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/HotkeyReconciler.js\":\"48a911601ce2ce06\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/WipeLocalDataDialog.js\":\"d1d0e9d6ed995e03\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionDispatch.js\":\"f1993d0dfe265112\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionKeyHints.js\":\"e0e94018052355b6\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionRefItems.js\":\"0995d229f3677c81\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/applyKeybindingOverrides.js\":\"bcda2cdf8d43ad2e\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockActions.js\":\"f116d1621e499239\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockMergeGesture.js\":\"b9f07914979d3ecd\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/canonicalizeChord.js\":\"563e75e6a8f10d5b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultContexts.js\":\"ead04a64fab767fd\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultShortcuts.js\":\"ab625c475eb90015\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/effectiveActions.js\":\"10daff711e8debf0\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/formatChord.js\":\"08dfdefdca4280b3\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureAction.js\":\"b57b0388c91f7ccd\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureBinding.js\":\"8d07a3fbe122f70b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/holdRegistry.js\":\"e21d3f83b8f11a93\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingConflicts.js\":\"0c5ba7a1d3c85f94\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingOverrides.js\":\"9cf6057ca357bb1f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/pointerAction.js\":\"42608dd7ece3e0eb\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/resolve.js\":\"b8b51b831d2dc91a\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/runAction.js\":\"e3eccf27ad96d055\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/sequenceMatcher.js\":\"606e560ee94b05af\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/types.js\":\"75ddb2914988227e\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionContext.js\":\"e6e8cf14092aa6e0\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionDiscovery.js\":\"9b264bd562f0cbe7\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/utils.js\":\"feeddef91a10ee0b\",\"/knowledge-medium/pr-preview/pr-507/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-507/src/sw/bootStore.js\":\"18647862ec031063\",\"/knowledge-medium/pr-preview/pr-507/src/sw/previewDatabases.js\":\"5c7936ea36da85cf\",\"/knowledge-medium/pr-preview/pr-507/src/sync/byteTransform.js\":\"80275884894abfb7\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/attachmentCleaner.js\":\"864184b2d3c996e0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/attachmentParts.js\":\"70661afd5085ec06\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleParts.js\":\"73c235f37f86df76\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleRecord.js\":\"8e547bc58bf0952d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/manifest.js\":\"bad1b4d5a3ed6b90\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/takeBundle.js\":\"eba48f26269db075\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/verifyBundle.js\":\"3c89a543a160457d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/cleaningStage.js\":\"a9c272e0db179362\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionKey.js\":\"9ceff38661feeffd\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionServer.js\":\"d6bc96c1a62075b3\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flip.js\":\"d939b352d6f6f2fa\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flipAttempts.js\":\"5c7a270d61982e81\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/pages.js\":\"c3d7032ac5e4ec8d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/preflight.js\":\"3b0d2d8753f62ff1\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/reseal.js\":\"ff77781badda7bc8\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runConversion.js\":\"0032e7b32c71efe6\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runLock.js\":\"9d7f6066727afe97\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealing.js\":\"d35b2c893c626e66\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealingStage.js\":\"3b58b098794bebeb\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/stage.js\":\"88cb41898d23ff3e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/verifyReseal.js\":\"26dad7364aa9b81a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aad.js\":\"9e8211cc4a41fc5a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aead.js\":\"7d4ea34787b1b620\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base32.js\":\"b983c7fdf82bc51c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base64url.js\":\"1f2e9f11a206434d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/binaryEnvelope.js\":\"31a8f280a9f70619\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/byteAead.js\":\"3c1294995707709a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/canary.js\":\"8d9612c44c50ce45\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentHash.js\":\"38335943ee566dcc\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentKey.js\":\"a42cc82acc1567b5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/derivedIdNamespace.js\":\"6fd72b3e5c3e20f9\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/envelope.js\":\"48e00be805820cd9\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/hex.js\":\"588b402925b46098\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/sha256Hex.js\":\"5114bf387789f2fe\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/workspaceKey.js\":\"f22c1df5ee472ba6\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/conversionState.js\":\"f4861a6ff6c58975\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/createEncryptedWorkspace.js\":\"e0b0a44d962110ba\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/pastedKey.js\":\"6f29afbf69e803cd\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"d5c0a407bf005b14\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/upgradeWorkspacePin.js\":\"72985b17b466a5eb\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/keyStore.js\":\"ff110e117f6d9471\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/mintWorkspaceKey.js\":\"52629af5a5d99c99\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/modePin.js\":\"f97c5299fbff598d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/openWorkspaceKeys.js\":\"65707cb33a37e2a6\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolveWorkspaceEntry.js\":\"898fc344f908472c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolver.js\":\"14ab573de902e274\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/workspaceAccess.js\":\"141e768179e2d8da\",\"/knowledge-medium/pr-preview/pr-507/src/sync/transform.js\":\"d6dafcf3964d131c\",\"/knowledge-medium/pr-preview/pr-507/src/themeBootDefaults.js\":\"701bde49daab95b4\",\"/knowledge-medium/pr-preview/pr-507/src/types.js\":\"ed058ed3dd96865b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/ClientLocalSettings.js\":\"704f0073f6232bac\",\"/knowledge-medium/pr-preview/pr-507/src/utils/abortableSleep.js\":\"32f27b05f7a70fea\",\"/knowledge-medium/pr-preview/pr-507/src/utils/array.js\":\"5c0aa3db87307e28\",\"/knowledge-medium/pr-preview/pr-507/src/utils/backlinkAutocomplete.js\":\"eb734862f70fa1fa\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockCrumbs.js\":\"7a49c2563cc685c8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockrefAutocomplete.js\":\"8064f5919a354e01\",\"/knowledge-medium/pr-preview/pr-507/src/utils/cadencedIdleJob.js\":\"d324c94ab486cfdc\",\"/knowledge-medium/pr-preview/pr-507/src/utils/callbackSet.js\":\"838b359d48bdcc79\",\"/knowledge-medium/pr-preview/pr-507/src/utils/clientId.js\":\"8e2f20f41ed03439\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirror.js\":\"81ceb9bceeb75a89\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirrorCompletion.js\":\"f42e8746d6f1124d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/copy.js\":\"0cdbc6f25aa00c02\",\"/knowledge-medium/pr-preview/pr-507/src/utils/crc32.js\":\"02342ad8dc7a4c0d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dailyPage.js\":\"ee0b88928237f696\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensics.js\":\"496fbf2b70944351\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensicsHooks.js\":\"28184a39952e83d4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/deleteBlockThroughUi.js\":\"196030f2b0e1e89e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dialogs.js\":\"bd098455b7973552\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dom.js\":\"93f56826fbaff8f9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/downloadBlob.js\":\"479e7d970c3868e5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/drawnWalk.js\":\"17e970f8ba163f2f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/exportSqliteDb.js\":\"30a32a53d9621cbd\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fileSystemAccess.js\":\"e7d3a36a1c3698ae\",\"/knowledge-medium/pr-preview/pr-507/src/utils/flipSlide.js\":\"061db9cef3ec3b87\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fnv1a.js\":\"00874a374d0c83ea\",\"/knowledge-medium/pr-preview/pr-507/src/utils/formatBytes.js\":\"76f5a7159d473897\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fuzzyRank.js\":\"9a6eeee2b373f984\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idbKeyedStore.js\":\"6af1048bc11567ec\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idleCallbackPolyfill.js\":\"f24da057c9261659\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardAwareScroll.js\":\"2e96ad0dafa61baf\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardViewport.js\":\"6dde85f7b51add51\",\"/knowledge-medium/pr-preview/pr-507/src/utils/lastWorkspace.js\":\"ee53fd3d7122e678\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutColumns.js\":\"59ff28a91912f2a5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionDom.js\":\"065cadd9c7b96b10\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionId.js\":\"0ab8aa0fcc316201\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkClickGestures.js\":\"c6619e7bd076dc66\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkTargetAutocomplete.js\":\"7347b6949de3612b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbCorruption.js\":\"fdc8006b1ac92638\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbRecovery.js\":\"68776764724e4e21\",\"/knowledge-medium/pr-preview/pr-507/src/utils/markdownParser.js\":\"8caaf7fbee61195a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/memoize.js\":\"bdd1653ee0a11358\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameFieldCommit.js\":\"ead785e82b16ffed\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameList.js\":\"4d230b4932e29929\",\"/knowledge-medium/pr-preview/pr-507/src/utils/navigation.js\":\"4256ca5ab922c1d5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/omnilinerNamespace.js\":\"d446411a475d3653\",\"/knowledge-medium/pr-preview/pr-507/src/utils/opfsPageScan.js\":\"e8152d3abe08f56c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelClearance.js\":\"2f95b72571b359df\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelHistory.js\":\"843e7bb316d0dda5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLanes.js\":\"2d84b1ad90144762\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLayoutProjection.js\":\"1599bce61bddfd5b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelScrollAnchor.js\":\"ea4f75623da74ed6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelUrlFlags.js\":\"a366a53d520c8db2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/platform.js\":\"33ac96c6e857abc8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/pluralize.js\":\"06419639e6835aa5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyCreation.js\":\"fbfbbe6e5b1f9144\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyNavigation.js\":\"d92d0d49f0f6b4f2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyValueContext.js\":\"930193e757145ac9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/react.js\":\"1e92ba5cc5048f28\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeDate.js\":\"d7c3dd7af28686ae\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeTime.js\":\"2941f1bfccc733c4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/renderScope.js\":\"69b789c910da8668\",\"/knowledge-medium/pr-preview/pr-507/src/utils/resolvedThenable.js\":\"f16d6eab408de89c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/routing.js\":\"b759e0891220bc5d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/safeMode.js\":\"dff530951663fc37\",\"/knowledge-medium/pr-preview/pr-507/src/utils/scheduleIdle.js\":\"c25f9068459246af\",\"/knowledge-medium/pr-preview/pr-507/src/utils/screenWakeLock.js\":\"69d82f9ac192261b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/selection.js\":\"9283c7876da135b6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/softKeyboardGrab.js\":\"d36a2b9e4cb2c01d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/startupTimeline.js\":\"569f943ec2830555\",\"/knowledge-medium/pr-preview/pr-507/src/utils/state.js\":\"db959a91c4dd934e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/string.js\":\"856ba92e50540b93\",\"/knowledge-medium/pr-preview/pr-507/src/utils/surfaceZoom.js\":\"972e2904000e0309\",\"/knowledge-medium/pr-preview/pr-507/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-507/src/utils/time.js\":\"0efb4d703279caac\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toast.js\":\"c8ebae43e09595f3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toggleStore.js\":\"615296346da28c4c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/untilStopped.js\":\"107e2e0338bb5e3e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/userActivity.js\":\"5bf45b9c70dbd36f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewTransition.js\":\"fa1c0ead4a993902\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewport.js\":\"f2cce750efb59724\",\"/knowledge-medium/pr-preview/pr-507/src/utils/webLock.js\":\"cdd18aa7afe3b590\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceRecovery.js\":\"220216687e6cbcda\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceSnapshotStore.js\":\"94d634be9e9468cf\",\"/knowledge-medium/pr-preview/pr-507/src/utils/zipArchive.js\":\"37ae69d1116bf10c\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-compiler-runtime.js\":\"aba84f415829ad9a\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-client.js\":\"29d4499f630992b4\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server-edge.js\":\"e0d5715853bc6c15\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server.js\":\"49f503b892bdda1f\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static-edge.js\":\"e1b2752dbff60463\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static.js\":\"4ec81e83fbee8c25\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-test-utils.js\":\"1092b573688e4a3a\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom.js\":\"f0b2512a1427fdde\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-runtime.js\":\"0ca6a61e5ed5a5b4\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react.js\":\"540f01b36e1cbea9\",\"/knowledge-medium/pr-preview/pr-507/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

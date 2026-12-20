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
		buildId: "9662e5f6cad3-e74f4941",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/\":\"53a61e3a06b55397\",\"/knowledge-medium/pr-preview/pr-507/index.html\":\"53a61e3a06b55397\",\"/knowledge-medium/pr-preview/pr-507/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-507/assets/FacadeVFS-HlBkoPE1.js\":\"abb1fc60e8d0bf15\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSCoopSyncVFS-BTxNXBoo.js\":\"41a5fdeac495a17f\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSWriteAheadVFS-CiVRkXPy.js\":\"e30249401df66dab\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-3vra9t17.js\":\"740d30edb5d23e9d\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-BF_A8o3p.js\":\"eb53fe0dd39816f5\",\"/knowledge-medium/pr-preview/pr-507/assets/worker-D2wkgaAM.js\":\"e9357fa44c821009\",\"/knowledge-medium/pr-preview/pr-507/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/pr-preview/pr-507/chunks/app-eeiNjURs.js\":\"fb9ef92e3edb9337\",\"/knowledge-medium/pr-preview/pr-507/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/pr-preview/pr-507/index.js\":\"14938fee61afb46f\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-507/assets/AccessHandlePoolVFS-v-tOVLKz.js\":\"1408a28d40bf4678\",\"/knowledge-medium/pr-preview/pr-507/assets/IDBBatchAtomicVFS-B8J4oErg.js\":\"30e4e14c34f3cb63\",\"/knowledge-medium/pr-preview/pr-507/assets/MemoryVFS-DCZHqwuS.js\":\"03ed463a3841b6e7\",\"/knowledge-medium/pr-preview/pr-507/assets/SimpleOpfsFileSystem-B8BMz0-w.js\":\"e3d14b9ebf53aa14\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-IePrUDTr.js\":\"49289f3ec1984af1\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-Bc57w5F3.js\":\"3270a120332d0595\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/pr-preview/pr-507/chunks/AccessHandlePoolVFS-CJ1TSDrI.js\":\"a5ca79693b7e61ea\",\"/knowledge-medium/pr-preview/pr-507/chunks/FacadeVFS-F02062-L.js\":\"10966b5710db25c5\",\"/knowledge-medium/pr-preview/pr-507/chunks/IDBBatchAtomicVFS-6PqTVZfx.js\":\"9ec8c315e2a358a4\",\"/knowledge-medium/pr-preview/pr-507/chunks/MemoryVFS-CsIQ_4It.js\":\"bb033bea4cec5a4e\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSCoopSyncVFS-DRHrpRkn.js\":\"1c073213f48f667e\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSWriteAheadVFS-C8VUC339.js\":\"ba8420bcd756bba6\",\"/knowledge-medium/pr-preview/pr-507/chunks/Preview-C10qm2yD.js\":\"f66fa0aaee13ca91\",\"/knowledge-medium/pr-preview/pr-507/chunks/SimpleOpfsFileSystem-skoySoUr.js\":\"179a32e828254ac9\",\"/knowledge-medium/pr-preview/pr-507/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/pr-preview/pr-507/chunks/card-BrG8vS6O.js\":\"eaf9ac98d3860c73\",\"/knowledge-medium/pr-preview/pr-507/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-BeiHutNn.js\":\"da5f7d1cdc631fb1\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/pr-preview/pr-507/chunks/freezeExtensionImports-DNW6EwZ-.js\":\"6d0566d012d6295a\",\"/knowledge-medium/pr-preview/pr-507/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/pr-preview/pr-507/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-BJGWO551.js\":\"2b416d0d58700909\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-async-eqGwUt44.js\":\"29e1dded544d723e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BK8dFW-3.js\":\"1f645e6c65c8c0ad\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BZMpHV5n.js\":\"083a3d1ea605e398\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BiqY3Jof.js\":\"59885d9306768f07\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CQenxrma.js\":\"f5e956d07c9dfb76\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DcRLO10D.js\":\"7a39fc301eab83ed\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DvGOlDHm.js\":\"e7a155bda8a80758\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-JqbzXs1d.js\":\"791051685e4394a4\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server-legacy.browser.production-BBobIrxT.js\":\"e135a412a32cba90\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.browser.production-GpfFjqoj.js\":\"8ce1801c91a106d4\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.edge.production-C1zZMu5A.js\":\"31df2d76b8ad9a45\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-uC7JnLCk.js\":\"df3315f712aa2391\",\"/knowledge-medium/pr-preview/pr-507/chunks/server.browser-CCEcw4HF.js\":\"d570f589a19cde6d\",\"/knowledge-medium/pr-preview/pr-507/chunks/textarea-xQWpWBAo.js\":\"2ab094e4a2d3f3da\",\"/knowledge-medium/pr-preview/pr-507/chunks/ui-CSf17-Ni.js\":\"b9dc308175ff66d1\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-CsXRlXYY.js\":\"8c5b5244a7062778\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-async-Djy41Vm5.js\":\"943e86c20abb023e\",\"/knowledge-medium/pr-preview/pr-507/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/pr-preview/pr-507/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/src/App.js\":\"05cd529750be08c4\",\"/knowledge-medium/pr-preview/pr-507/src/appUpdate.js\":\"ebda4f2fb675194d\",\"/knowledge-medium/pr-preview/pr-507/src/appVersion.js\":\"738d270097988142\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/initialLayout.js\":\"d9ffd44f052f2289\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/openWorkspaceData.js\":\"caff333b802c1679\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/resolveWorkspace.js\":\"5791b2a60f680250\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/workspaceBootstrap.js\":\"c7fb37e99d7565b9\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockComponent.js\":\"c09c1762bb279bb0\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockCrumbs.js\":\"9511e5d97f651c91\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockEditor.js\":\"801aaecbb34740da\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockLoadingPlaceholder.js\":\"ba7937443f73f3df\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockProperties.js\":\"4476492e6cc46a2b\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockSearchPicker.js\":\"905a389708297de1\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConfirmBulkDeleteDialog.js\":\"778f099e1a9a01d4\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConsentDialog.js\":\"2b3e25479bd5ffe3\",\"/knowledge-medium/pr-preview/pr-507/src/components/DividerHandle.js\":\"286d95b1a76790b9\",\"/knowledge-medium/pr-preview/pr-507/src/components/DraftEditor.js\":\"6653f04f4962e6a4\",\"/knowledge-medium/pr-preview/pr-507/src/components/GutterPill.js\":\"094ffdd75042352d\",\"/knowledge-medium/pr-preview/pr-507/src/components/Header.js\":\"5702f476de858456\",\"/knowledge-medium/pr-preview/pr-507/src/components/LazyBlockComponent.js\":\"588c7488c5911be2\",\"/knowledge-medium/pr-preview/pr-507/src/components/Login.js\":\"1a2d46a6d29ab9ac\",\"/knowledge-medium/pr-preview/pr-507/src/components/SourceReview.js\":\"ad1c30f497be761c\",\"/knowledge-medium/pr-preview/pr-507/src/components/ZoomableSurface.js\":\"85da3686a5d6e349\",\"/knowledge-medium/pr-preview/pr-507/src/components/editModeKeepalive.js\":\"2287ab8cacf50785\",\"/knowledge-medium/pr-preview/pr-507/src/components/hiddenCharacters.js\":\"afb8590d7862e67d\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d4e7fdafc658e291\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f5a41cd5b1b72aae\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefPropertyEditor.js\":\"f6f98d9076d1c337\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefTargetTypePicker.js\":\"5dc610162840deff\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/SelectPropertyEditor.js\":\"8ed5b77391aa093e\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/TypesPropertyEditor.js\":\"112f6cc65bf62866\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/defaults.js\":\"da4708f6441c404b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/kernelValuePresets.js\":\"800f82ac9257ec16\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/selectablePresets.js\":\"e97997d9facac06c\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/typesPropertyUi.js\":\"594e9c3ba8898679\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/AddPropertyForm.js\":\"8771b4077167987a\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyPicker.js\":\"c147933c343d97b3\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyRow.js\":\"fa9b4686ededf4cf\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/Rows.js\":\"12298258475a4b92\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/actions.js\":\"d2929f55ff44eaee\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/declarationOnly.js\":\"90ab1e5c8396ef1f\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/layout.js\":\"aa390fb2fc715d3a\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/model.js\":\"7d48a71ea22029e6\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapeUi.js\":\"daefb56a0a022414\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapes.js\":\"ad3b3c4e354c3734\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/usePropertyEditingActivation.js\":\"0bc7a5d625cdbd17\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/visibility.js\":\"e4cf082b8be67c7f\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanelSections.js\":\"122876fdfa149fe0\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockEmbed.js\":\"0827c1170263da78\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockLink.js\":\"296fe9be81454963\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockRef.js\":\"224a5593c8b23d40\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/CompactReferenceLink.js\":\"ca3c8ce82414e488\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/ReferenceLink.js\":\"3c9d18bd743991ea\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuard.js\":\"45a4e61a43f490b3\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuardContext.js\":\"897b5f7ee0e31cad\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/linkInteraction.js\":\"9bff1279437dfcd3\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/referenceLayout.js\":\"9d48dc95d82efcfb\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/useBlockRefAncestors.js\":\"e1fcd92871a3a96f\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockGutter.js\":\"5057d6f751476fb0\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockInfoDialog.js\":\"a1c6218834fda999\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockReadText.js\":\"31b78a7c974463e3\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockTypeBlockRenderer.js\":\"0065289e28d4290a\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BulletHoverCard.js\":\"d601d2d3754d5944\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorContentRenderer.js\":\"778e629db68ea54c\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"9b6ea3a87450c5d6\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ColumnResizeHandles.js\":\"b4800274b4af7019\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"9fe6de393b29d786\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/DefaultBlockRenderer.js\":\"55e20d3e5757ad2c\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/LayoutRenderer.js\":\"730c6b72b32e9217\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MarkdownContentRenderer.js\":\"258a6ece64a2c139\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MissingDataRenderer.js\":\"7edf7bee89e44f27\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PanelRenderer.js\":\"32051a2b9d795500\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PropertySchemaBlockRenderer.js\":\"2c5f7b97e9fc9f79\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/TopLevelRenderer.js\":\"1bbe94ca43b974b7\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockGutterMode.js\":\"58dae05fb9d63d94\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockTitleText.js\":\"b94e05c2185f3d4a\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/layoutRootContext.js\":\"a5ccbcc9d25e9bf7\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/TypeChip.js\":\"204af30ad6af0967\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/chipStyle.js\":\"3ea170ad8ceebb11\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/anchored-floating.js\":\"0286443de3d1ad20\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/button.js\":\"729f3e246188419a\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/card.js\":\"bbedd537fc861160\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/checkbox.js\":\"a7b18d04f666b7c1\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/collapsible.js\":\"bb389477c3b33443\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/command.js\":\"2ff4ec3943c7253c\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/context-menu.js\":\"7ef7a4df828fb562\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dialog.js\":\"7336da205f9a211f\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dropdown-menu.js\":\"1f05d41c457d8bfd\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/floating-listbox.js\":\"3f95e882a8fed176\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/index.js\":\"61c760b3977da66c\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/input.js\":\"b3d3acea891713f4\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/kbd.js\":\"2ac566963d8ae54d\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/label.js\":\"8e0f6063f1b22cfe\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/textarea.js\":\"98e97d8f6cc34d78\",\"/knowledge-medium/pr-preview/pr-507/src/components/useEditModeYieldKeepalive.js\":\"72cc5ddc7d067459\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/BootFallback.js\":\"1de4b4b434861814\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/FocusedRowLazyMount.js\":\"e5cfe1f803e71578\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LazyViewportMount.js\":\"465e8f708d7a5c70\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LocalDbCorruptionFallback.js\":\"ec27094d814a9489\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/error.js\":\"bad97990187f451f\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/lazyMountRegistry.js\":\"2395a625d3d5a6e9\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/suspense.js\":\"7d7bfd4c66cbfd48\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/CreateWorkspaceDialog.js\":\"930ec969e3bcc8b3\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/PendingInvitations.js\":\"295ecafa30e2455b\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/SyncProgress.js\":\"8135302e695cd075\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/UnlockProgress.js\":\"6f98870e886195c4\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceKeyGate.js\":\"a5cbce25ce6680e4\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSettingsDialog.js\":\"f8028b88afb39f6d\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSwitcher.js\":\"09d71dfaed5360d8\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSyncGate.js\":\"2f18da99803af826\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlow.js\":\"65b1150d18db66b8\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlowHost.js\":\"888d51dc09f72dc6\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/EncryptionSection.js\":\"3327d031f10bcd11\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/attachmentPrompts.js\":\"9540ed7be27f090b\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/bundleFolderPrompts.js\":\"ab9a0af3b4a99a4d\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowDeps.js\":\"b81f05d8583f7f0b\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowStore.js\":\"485c7c4a2da8c5cf\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/flowUi.js\":\"5a5241d462e9450b\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/useConversionRun.js\":\"7347ed352f0f52ac\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/keyUi.js\":\"73f21b408f947ef5\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnKeyLoss.js\":\"2e0722b932c9eb12\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnServerE2ee.js\":\"16d5c988d0e7a958\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/workspaceUnlocked.js\":\"748960dc540a675b\",\"/knowledge-medium/pr-preview/pr-507/src/context/backgroundSubtree.js\":\"9ca381a4139cd106\",\"/knowledge-medium/pr-preview/pr-507/src/context/block.js\":\"2bbd57096dd80025\",\"/knowledge-medium/pr-preview/pr-507/src/context/layoutWsContext.js\":\"8917e5ae53a4fe3d\",\"/knowledge-medium/pr-preview/pr-507/src/context/propertyDisplay.js\":\"03e03185fae4f159\",\"/knowledge-medium/pr-preview/pr-507/src/context/repo.js\":\"e541a4bb4dff5aa5\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasClaim.js\":\"2a012525bc7824ed\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasSeatNamespace.js\":\"97363f3be77b5496\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockData.js\":\"205ace8630c9b14b\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockType.js\":\"42a20339d38cd918\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/changeScope.js\":\"92227e595798ae42\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/codecs.js\":\"913180133b67ffc1\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/derivedData.js\":\"e4fa01072efda6ad\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/errors.js\":\"3a609b126dd480fd\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/events.js\":\"e9e6b80eb363e956\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/handle.js\":\"a667f79a518ad714\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/index.js\":\"7609e5e9fdd61245\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/mutator.js\":\"3ad54ad6d0288d72\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/processor.js\":\"1405f59adbc0b446\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/propertySchema.js\":\"c2aea1a0992cc0e0\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/query.js\":\"628ab3118103365d\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/sameTxProcessor.js\":\"3f12231f866dbfaa\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/schema.js\":\"a667f79a518ad714\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/tx.js\":\"a667f79a518ad714\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/typedBlockQuery.js\":\"095ea38298e55287\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/user.js\":\"526bf38e3aeb5a31\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresetCore.js\":\"fab71dd686e8644e\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresets.js\":\"ccd3469752f88a4a\",\"/knowledge-medium/pr-preview/pr-507/src/data/attachmentCleanerIOVerb.js\":\"0295bd146e82ffb3\",\"/knowledge-medium/pr-preview/pr-507/src/data/block.js\":\"4244f8a8e1d6a82f\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockCache.js\":\"cf44a9e1c0311f12\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockId.js\":\"889f3e92e24a70c5\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockLiveness.js\":\"3aa783b004501163\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockMerge.js\":\"4ef25a8df8a0365a\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockSchema.js\":\"46602ceeae8574a8\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypeLookup.js\":\"6f0cf77e4b4334fb\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypes.js\":\"e31132504466f900\",\"/knowledge-medium/pr-preview/pr-507/src/data/childrenView.js\":\"714144812278041d\",\"/knowledge-medium/pr-preview/pr-507/src/data/clientContext.js\":\"5db55b3571ab1ffc\",\"/knowledge-medium/pr-preview/pr-507/src/data/dbFileSiblings.js\":\"1e798496aa1b96d9\",\"/knowledge-medium/pr-preview/pr-507/src/data/definitionSeeds.js\":\"3db130e1f74ebb74\",\"/knowledge-medium/pr-preview/pr-507/src/data/derivedIds.js\":\"f3e02877181fe1de\",\"/knowledge-medium/pr-preview/pr-507/src/data/drawnSubtree.js\":\"a950fdb1ef5bec48\",\"/knowledge-medium/pr-preview/pr-507/src/data/facetBridge.js\":\"b918c39c0ce28212\",\"/knowledge-medium/pr-preview/pr-507/src/data/facets.js\":\"3ac018bdcbf8a63e\",\"/knowledge-medium/pr-preview/pr-507/src/data/globalState.js\":\"29ea9873ef2fc87f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/aliasClaimRederiveProcessor.js\":\"92d1c398d3790d52\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/ancestorBatch.js\":\"b4876f89c4a45390\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/blockTypeTypeifyProcessor.js\":\"55aafbfe95ecc6a0\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/clientSchema.js\":\"d2b33e3a739bd536\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/commitPipeline.js\":\"8bf670ec608b5577\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/devAssertions.js\":\"2d185549f3e5c601\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/firstSync.js\":\"61191c0802826a01\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/freshInitialLoad.js\":\"9d5a486e24c765cc\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/graphBackfillClaim.js\":\"b811aefa7bb4576a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/handleStore.js\":\"d9fcdae31f8f6b35\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/idleMarkerJobs.js\":\"28348e0f52791ade\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initialDownload.js\":\"d6af20ff916e48e2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initializeClientDatabase.js\":\"ef2a8785f775dea5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/jsonCanonical.js\":\"523c4923553f8fbe\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelInvalidation.js\":\"0d07b333ab6edba1\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelProcessors.js\":\"14163309fa755187\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelQueries.js\":\"2de080f1d61fb118\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/mergeTypeMembershipProcessor.js\":\"8c66d17ea2ac03d0\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/normalizeReferencesProcessor.js\":\"c6ec14c29dd8b2b7\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/paneInteractionInvalidation.js\":\"fc8d21cef741bb51\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/poolInstrumentation.js\":\"d10be9dea29e0873\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/processorRunner.js\":\"44f39af3858a7dbc\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyCellBackfill.js\":\"abd7f69f86d27dc2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildMint.js\":\"58c544808ca4af2a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildrenProcessor.js\":\"e26dab8ddd1c40b2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0d7fed7033484b10\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionSynthesis.js\":\"5d5cedbed460e690\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyEditRefusal.js\":\"e654d34c86300c2d\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyKeyScan.js\":\"b57a3d1b78dc6ce9\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertySchemaResolution.js\":\"5a6b313de548d0c1\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyValueEdits.js\":\"a47f5113fdefe288\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/raiseProtocol.js\":\"f36aeff8bedc977e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readBatch.js\":\"0760ea73abe2d339\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readerCatchUp.js\":\"852de9ddf6af0697\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/refProjection.js\":\"d3b78c8d6709f395\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetLookups.js\":\"47bf40f6d3bca307\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetProcessor.js\":\"c0d5866c8253663f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/replayMerge.js\":\"8888b4d41282a03a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/sqlBinds.js\":\"3d5cbdbe53e8b6ba\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"515196c722825951\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/arrivalProcessors.js\":\"fb1e832687481ae5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/invalidate.js\":\"e422c7b6c7a1f9a6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/materialize.js\":\"30bbcfea9601d35a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/observer.js\":\"8e9f3d5181724d7b\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/reconcile.js\":\"78ee337e2de61d8f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/timingMetrics.js\":\"d783ff092d7a8aa3\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/treeQueries.js\":\"396c69a8198591a2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txEngine.js\":\"90d4c5b348a61b5f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txSnapshots.js\":\"070708bd1e67bd7b\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/typedBlockQuery.js\":\"6bf2cdb5413bcf6f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/undoManager.js\":\"c6640ac2e04c14db\",\"/knowledge-medium/pr-preview/pr-507/src/data/invalidation.js\":\"06277c1bc53dfce0\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelDataExtension.js\":\"0b479aec40965c6d\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelPage.js\":\"bbe118a9dce258b7\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelValuePresetCores.js\":\"99f3f2bca490f9eb\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbCorruptionSignal.js\":\"482120f93a48709f\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbStorage.js\":\"a52ef27b9b34ce53\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbVfs.js\":\"2f9f708d14de0a96\",\"/knowledge-medium/pr-preview/pr-507/src/data/localSchema.js\":\"ed71ff55bd5350e4\",\"/knowledge-medium/pr-preview/pr-507/src/data/maintenance.js\":\"79ae75aa7c3c5839\",\"/knowledge-medium/pr-preview/pr-507/src/data/mergeProperties.js\":\"4f2bcd816b5fda27\",\"/knowledge-medium/pr-preview/pr-507/src/data/metricsConsoleHook.js\":\"5a357bb27c8b3cbd\",\"/knowledge-medium/pr-preview/pr-507/src/data/migrationsPage.js\":\"167356e9f2416079\",\"/knowledge-medium/pr-preview/pr-507/src/data/mutators.js\":\"4c8c6f3f0691012f\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKey.js\":\"3e03e46ef6a8c9c3\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKeyPlacement.js\":\"22d3afaf25878792\",\"/knowledge-medium/pr-preview/pr-507/src/data/outlineSurface.js\":\"be82bb6df6a96de2\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingEditorContent.js\":\"fc9ce8a909fad74e\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingUploadsSql.js\":\"52c32cff825e3740\",\"/knowledge-medium/pr-preview/pr-507/src/data/pluginStateExtensions.js\":\"7b8e2574179a9a14\",\"/knowledge-medium/pr-preview/pr-507/src/data/powerSyncLogger.js\":\"0b9d7a4643b56b81\",\"/knowledge-medium/pr-preview/pr-507/src/data/projectorRuntime.js\":\"b4d6fb81e5f536d1\",\"/knowledge-medium/pr-preview/pr-507/src/data/properties.js\":\"a5efbaff78158437\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertiesPage.js\":\"b017fa815edff30a\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyChildren.js\":\"1789f70e1bb7655a\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionFanout.js\":\"bb0c4a47b69be633\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionMetadata.js\":\"a43a3a1ed8055986\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionRegistry.js\":\"fb4a0153996d8825\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDisplayMode.js\":\"8f6ecd3c2ab9259a\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyRowCreation.js\":\"5626335ccc4654b2\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySchemaCreation.js\":\"0b7fb6026affb758\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySeeds.js\":\"a0c3519e03823769\",\"/knowledge-medium/pr-preview/pr-507/src/data/recentsPage.js\":\"a2b852b7d046db60\",\"/knowledge-medium/pr-preview/pr-507/src/data/refTargetComparableProperty.js\":\"a8409da146cc985f\",\"/knowledge-medium/pr-preview/pr-507/src/data/referenceBlock.js\":\"22ccdd8107ece510\",\"/knowledge-medium/pr-preview/pr-507/src/data/rejectedUploads.js\":\"e8c7d1dda5255b6d\",\"/knowledge-medium/pr-preview/pr-507/src/data/releasePowerSyncConnection.js\":\"2e72c1d6fae5bcf9\",\"/knowledge-medium/pr-preview/pr-507/src/data/repo.js\":\"f6a9604a694f162d\",\"/knowledge-medium/pr-preview/pr-507/src/data/repoProvider.js\":\"69e1e61a50fdaebc\",\"/knowledge-medium/pr-preview/pr-507/src/data/rowProperty.js\":\"d2994dad84460b3f\",\"/knowledge-medium/pr-preview/pr-507/src/data/searchFilter.js\":\"9de785db5057f1fc\",\"/knowledge-medium/pr-preview/pr-507/src/data/seedIdentityLedger.js\":\"1c648d9e673984f4\",\"/knowledge-medium/pr-preview/pr-507/src/data/stateBlocks.js\":\"0988b71e117903a0\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralEditPolicy.js\":\"5adf74620c35090c\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralInsert.js\":\"714623fc01d29d18\",\"/knowledge-medium/pr-preview/pr-507/src/data/subtreeDelete.js\":\"b75059d556a8568f\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncStreamLock.js\":\"b1ab43c7c6f81255\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableSqlRecognizer.js\":\"bfd57056fabf51c7\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableWriteGuard.js\":\"745cca08c44926d4\",\"/knowledge-medium/pr-preview/pr-507/src/data/targets.js\":\"b4610fa0b7cbb444\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeColors.js\":\"2b1e8aa17bd83d7f\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionMetadata.js\":\"0b3c36ca12d8243a\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionRegistry.js\":\"23963180dc4e1be9\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeExtraction.js\":\"cc7bc4a88692602e\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeInitialValues.js\":\"4d2434d65c6c316a\",\"/knowledge-medium/pr-preview/pr-507/src/data/typePropertyGroups.js\":\"a021489e927ad0c5\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeSeeds.js\":\"4989e445706d0d35\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeTagger.js\":\"5b988d6220fa4ab5\",\"/knowledge-medium/pr-preview/pr-507/src/data/typedRecords.js\":\"52528292d7c7a555\",\"/knowledge-medium/pr-preview/pr-507/src/data/typesPage.js\":\"77865aac66487464\",\"/knowledge-medium/pr-preview/pr-507/src/data/userPrefs.js\":\"3bb1d4ee44b59648\",\"/knowledge-medium/pr-preview/pr-507/src/data/userSchemasService.js\":\"73025dd6ff44570c\",\"/knowledge-medium/pr-preview/pr-507/src/data/userTypesService.js\":\"5948f4db23c7f008\",\"/knowledge-medium/pr-preview/pr-507/src/data/valuePresetRegistry.js\":\"c5672e635203a7d3\",\"/knowledge-medium/pr-preview/pr-507/src/data/visibleChildren.js\":\"096d38ac40007c22\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceConversion.js\":\"d258701afc7b4b5b\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceFirstSync.js\":\"8fb20645a4e0fb28\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceIdNamespace.js\":\"f726d9736a973d0a\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceSchema.js\":\"333bf3e06c879e92\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaces.js\":\"0d371c30ced6e936\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadLog.js\":\"d78091731118ad5e\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-507/src/editor/BlockPasteShellDecorator.js\":\"9af516e0dd98dd2b\",\"/knowledge-medium/pr-preview/pr-507/src/editor/atTrigger.js\":\"dca12320f0edd8a7\",\"/knowledge-medium/pr-preview/pr-507/src/editor/autocomplete.js\":\"f6470509a99b12cf\",\"/knowledge-medium/pr-preview/pr-507/src/editor/codeMirrorExtensions.js\":\"e2a4c5add24d7a56\",\"/knowledge-medium/pr-preview/pr-507/src/editor/contentFlush.js\":\"277c1e51dad24b1e\",\"/knowledge-medium/pr-preview/pr-507/src/editor/defaultInteractions.js\":\"7d864601788c5cc0\",\"/knowledge-medium/pr-preview/pr-507/src/editor/editSettleSignal.js\":\"6c01bb91ded6583f\",\"/knowledge-medium/pr-preview/pr-507/src/editor/insertImage.js\":\"dd4d285ed08073f4\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceCompletionRange.js\":\"905cd626658e54ac\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceTargetTypes.js\":\"54d15cfd46d66eb9\",\"/knowledge-medium/pr-preview/pr-507/src/editor/syntaxContext.js\":\"9b60248e76516629\",\"/knowledge-medium/pr-preview/pr-507/src/editor/triggerMatch.js\":\"3f0dedcc36a2fdda\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/AppRuntimeProvider.js\":\"c27a4688cd73cd16\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/BlockFocusShellDecorator.js\":\"7dacb488c9947eef\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/ExtensionRenderBoundary.js\":\"a26249e30405ab89\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/PanelContentRecovery.js\":\"149a508f6744e4ae\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/apiCatalog.js\":\"d1e1a0f05b71b116\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/appRuntimeController.js\":\"ab3c073d609551fc\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/approveExtensionHere.js\":\"d1307b2e4cedc08d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/armedCutAppMount.js\":\"e6321fd95f8ef08b\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/batchableKeyedStore.js\":\"a5877dae5d6ab384\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockInteraction.js\":\"31ee89741a741133\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockSelectionAction.js\":\"fc59976efce99a66\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/buildApprovalRecord.js\":\"cbb89cc5970db56a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compileExtensionModule.js\":\"3bd142a0e02de640\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compiledModuleCache.js\":\"773760e0f57cda87\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/confirmExtensionApproval.js\":\"4e2d7ba0c06dc53c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/continuousGestures.js\":\"6306937eb653345f\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/core.js\":\"b917da066830d24c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/defaultRenderers.js\":\"7387f552d4276037\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/definitionFanoutAppMount.js\":\"eef42e92229ea13c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dialogAppMount.js\":\"c017f3a8ca5923e9\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensionSeeds.js\":\"76e6f7887f5a3622\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensions.js\":\"e9b68b629186e806\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/exampleExtensions.js\":\"ca7832b371814404\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionApprovalStatus.js\":\"4030cb94eb210ae0\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionImportPolicy.js\":\"41b46df6a3b243dd\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrorToast.js\":\"b35138446a9a3116\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrors.js\":\"04f2e4fec752d92e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLookup.js\":\"7070765b732dada3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionToggles.js\":\"d83a8dccfed1a50a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionUtilitiesCss.js\":\"c485ab58e6bf88b6\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionsUnderReview.js\":\"5a875e2cda45c400\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/kernelPageDeletionGuard.js\":\"ac6e0afa4eec825a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/liveRuntime.js\":\"6ffde22464e7735c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/normalizeExtensionSource.js\":\"7691877623a8c61e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/openExtensionsSettings.js\":\"cb761a9447baedf7\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/overridesCache.js\":\"5e714162682da875\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/pluginIds.js\":\"e60d6f70d1314aa3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/processorRejectionToast.js\":\"0e9e47c6e3d77270\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeActions.js\":\"3610db8f01ec3330\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeContext.js\":\"fcf9907b5ec0078d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticAppExtensions.js\":\"0c443894a4890408\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticDataExtensions.js\":\"379a623208cf855e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/toastAppMount.js\":\"4bd723666afc8567\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/transpileExtension.js\":\"77319cf64d231694\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useOverrides.js\":\"75721e560a949145\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useShortcutSurfaceActivations.js\":\"6dbcad284b7d3ab8\",\"/knowledge-medium/pr-preview/pr-507/src/facets/discoverToggleTree.js\":\"478cce6060f5ad4c\",\"/knowledge-medium/pr-preview/pr-507/src/facets/facet.js\":\"0c67ea3c6fd82b75\",\"/knowledge-medium/pr-preview/pr-507/src/facets/resolveAppRuntime.js\":\"74ce4c468bb2a9b0\",\"/knowledge-medium/pr-preview/pr-507/src/facets/runtimeEvents.js\":\"120b4f2b4d46cf48\",\"/knowledge-medium/pr-preview/pr-507/src/facets/togglable.js\":\"2f3a47e06c075ee0\",\"/knowledge-medium/pr-preview/pr-507/src/facets/variantFacet.js\":\"77d14d1ea5147d0b\",\"/knowledge-medium/pr-preview/pr-507/src/facets/verbFacet.js\":\"620976e651226fbc\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/block.js\":\"87647b85f6eba50b\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/focusedChild.js\":\"2f56a13f87899d26\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/propertySchemas.js\":\"fc4e7d9a07bab49e\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/typeRegistry.js\":\"b5492078d5bfa779\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAncestorCrumbs.js\":\"4618ce9f3be385e5\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAutocompleteListbox.js\":\"77843512c9273a8a\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedSearch.js\":\"9b585058296d2c01\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedValue.js\":\"049cfc9d3bfc1c57\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useFacetValue.js\":\"1736f1223055d3e6\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsFocalRender.js\":\"2f1f473923f9034e\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsReadOnly.js\":\"85769b85fecb69e3\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMaterializeBacklog.js\":\"744fbd4e657737eb\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMinuteClock.js\":\"40c1034e4f13edc7\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePanelLayoutProjection.js\":\"0deea758193c1c1c\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePendingInvitations.js\":\"1d7ca44935269b4f\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRendererRegistry.js\":\"18bc51c69d3f3773\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRetainedFieldRows.js\":\"891ec0e448693cba\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useWorkspaces.js\":\"dd855b31a6dfaff5\",\"/knowledge-medium/pr-preview/pr-507/src/lib/utils.js\":\"4e5216a6886d9fad\",\"/knowledge-medium/pr-preview/pr-507/src/main.js\":\"73e5d7e1ae502be8\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/MarkdownImage.js\":\"44034e7695edbad9\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/blockSeparators.js\":\"3b0ffe0b3acfb0fc\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/context.js\":\"3a1d9f22272e5d64\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/defaultMarkdownExtension.js\":\"dc79bd1e8163111d\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/extensions.js\":\"d9c77236a0b02e13\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/renderMarkdownHtml.js\":\"9cad8e4c7fe0950c\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceLines.js\":\"011a55965c14a3c5\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceSpan.js\":\"eebbf1b2ecbb260b\",\"/knowledge-medium/pr-preview/pr-507/src/minimal-editor.js\":\"7f96ac7b22b9307b\",\"/knowledge-medium/pr-preview/pr-507/src/paste/armedCut.js\":\"7056dddb4491da4a\",\"/knowledge-medium/pr-preview/pr-507/src/paste/captureMediaVerb.js\":\"ea08a1eeee01b4d5\",\"/knowledge-medium/pr-preview/pr-507/src/paste/clipboard.js\":\"63603c69af5ae098\",\"/knowledge-medium/pr-preview/pr-507/src/paste/decision.js\":\"e37afac6a7b93e25\",\"/knowledge-medium/pr-preview/pr-507/src/paste/operations.js\":\"a049d14c26a3b9d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/AccountHeaderItem.js\":\"d7a490e68570fd6a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/index.js\":\"5015a2a12a8702a6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"d81f7da4dc8bd5db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askAgent.js\":\"db8c1d133b46b6d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askedStore.js\":\"91a306666e6e1eab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"5601a6db2a00c17d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/chipState.js\":\"38462d44a830cf18\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/dataExtension.js\":\"c791c1fb11626bbf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/index.js\":\"ee764efe9fabc686\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"042fdf954e22f521\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/retryAgent.js\":\"3ba603e5db5e6108\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/schema.js\":\"1bf5e3f151509dda\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/AgentTokensDialog.js\":\"fae9f895adb1e477\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/BridgePairingDialog.js\":\"cf72491bbf555698\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/addMedia.js\":\"b9caab4d51dbec9a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/backlinks.js\":\"5efb35f90139a0c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/block.js\":\"851c3ada4037e77c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/context.js\":\"d894f15240f219e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/displayIds.js\":\"18c98f5eaec0e186\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/index.js\":\"3634fb331d25f7a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/outline.js\":\"390cdf3aed0ff757\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/properties.js\":\"12b5bd5c04c5de64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/refs.js\":\"29a3343e06732424\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"debe9e0b0ce1eaae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/search.js\":\"d843d9b39853a86e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/shared.js\":\"66593fca70e8e945\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"dcba31d64a0f6953\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/text.js\":\"de79b1464cfd04d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentWrites.js\":\"3de0d72332fa8d1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/authoringCatalog.js\":\"6e23e6e2bd167baf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/blockRefTargets.js\":\"9fe4cd78c9a014d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridge.js\":\"08f8a575188da9d4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridgeLoop.js\":\"15f84b8545969d5e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/changeHistory.js\":\"23bd966ba81c0479\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commands.js\":\"098d0ef5f47ed012\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commentsCommands.js\":\"6e9b49f6912eb849\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataExtension.js\":\"8b634ce1e6b65fd3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataModelGuide.js\":\"72258e103f0749c2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dayPropertyInputs.js\":\"e6fdd5461ad13679\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/describeRuntime.js\":\"1fa31997fc327150\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/extensionLint.js\":\"6bd63273656b1d39\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/grainAudit.js\":\"0d8621665c7fc46d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/healthCommand.js\":\"b13d2711ab340612\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/index.js\":\"460552cf4d138336\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/presetIdentity.js\":\"05372f9e29ca870c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"e50a16d9d20c056e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/readMedia.js\":\"53116d99ff603d27\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/schema.js\":\"a71a4d6073525b3c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/serialization.js\":\"02a7011c8da2054d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/targets.js\":\"8903ef0dd0a82ffc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/tokens.js\":\"c551dc34ae720163\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/watchEvents.js\":\"0b275b2def2058f0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/workspaceGuard.js\":\"d327c0e9efacbeda\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/writeCommands.js\":\"daa88e0844c2490e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/AliasCollisionToast.js\":\"834716385af4dbe6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/DuplicateNameBanner.js\":\"289dc32f14bc4a7e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/collisionMerge.js\":\"c016bbeabc40394f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/dataExtension.js\":\"80fbd7ea2db631d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/index.js\":\"03081e6508944cbe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/mergeCollisionAction.js\":\"d71758e1bd123d5b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/pageStyling.js\":\"1bc928f25caaccd6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/rejectionToast.js\":\"6ee405f1797c2db6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/syncProcessor.js\":\"ab1e5556af7ef2b1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/actions.js\":\"30e7a506246cdf0c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/addComment.js\":\"41b7f3ab08c711cb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchor.js\":\"a22b2b54169008ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchorState.js\":\"174ce199ac3b3526\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentCard.js\":\"8d71f4111f76f301\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentLinks.js\":\"a6746db6051db03d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentMoveActions.js\":\"7f164a32e82573c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentTargetPicker.js\":\"a0dc3484c9073f9d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/confirmThreadDeletion.js\":\"b9da7f09ef1415d2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/container.js\":\"8305db147a2aff1e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/dataExtension.js\":\"69828168b0c39bec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/deleteComment.js\":\"23e64eeb124ef1b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/highlights.js\":\"c71230788eaaa854\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/index.js\":\"ddec22a64e0a0190\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/linkedCommentsPill.js\":\"5580b9e64cc32440\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/margin.js\":\"a3283c05947ca0be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginAnchorLinks.js\":\"7465bc24dbbc2dfb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginSchema.js\":\"1c92d5f1ad9a11b6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/newComment.js\":\"1d2f896ff62a21e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/placement.js\":\"9128254e72740eaf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/queries.js\":\"fee9fd14e870c846\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotePosition.js\":\"70fe029d154deff5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedIn.js\":\"b30c684a356382ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedRange.js\":\"b531d433abce255e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/rangeRefs.js\":\"dee6d27d02140581\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readHighlights.js\":\"fd9e9e50be199359\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelection.js\":\"f4173ad2c05e1265\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelectionUi.js\":\"a20d786768a05110\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/reanchor.js\":\"b610eede22c6ff73\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/schema.js\":\"9001e6390b7f1e6b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scope.js\":\"85b15c15849ff0d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scopeThreads.js\":\"fc924bc0bf7a6a86\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/splitRetarget.js\":\"42f3882eacc6cc90\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestionCard.js\":\"c15c02f9099b1dc6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestions.js\":\"64810426b71c3cc7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaries.js\":\"0236b0a012ad0008\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaryBatch.js\":\"4161fb84f99c114f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/surface.js\":\"33c72c28bde5f90d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threadNavigation.js\":\"73efb7b9a01b4cbe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threads.js\":\"6d496c2985b23660\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/ui.js\":\"c0d32848f8e33f30\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/uiStore.js\":\"0f981fe79c44c98f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/appIntents.js\":\"2a580431f1256212\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/confirmSharedContent.js\":\"b06986812c80ce97\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/index.js\":\"af58f42ef36bc4b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/index.js\":\"db2af02c0e9268cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/status.js\":\"a5b3471376caee0a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"cdb0aa60e43432ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaBlockRenderer.js\":\"a41ac7b36f0c16dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaDownLaneReplicator.js\":\"e93765215bf4a18d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaUploadReconciler.js\":\"b8289684d5987136\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetDownLane.js\":\"11d4be670c8dbc44\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetResolver.js\":\"e2d835d6a4031184\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetUpload.js\":\"dbeb64aba4c36ba4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/attachmentCleanerIO.js\":\"7ecff2b456a41aaa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/supabaseAuditIO.js\":\"40972216436175f3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/blobStore.js\":\"2b398c3ae6364c25\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/browserMedia.js\":\"40f6d59853d07c36\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/byteStore.js\":\"dd07496d6a6ec08a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanerIO.js\":\"46ec63ada8fbfdf2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanupAttachments.js\":\"5aece3ca116423af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/dataExtension.js\":\"938eb898520e9fb1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/downLane.js\":\"643cc1ad4bccac98\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/index.js\":\"dddb31244335dd32\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/insertImageContribution.js\":\"f08a7a6c7a7b2900\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneArming.js\":\"8ab037c5fb6b285e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneLock.js\":\"762a6dc752d692dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaBlock.js\":\"c1f2aacb6aef00e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaCapture.js\":\"2386880af8f5e604\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaLanes.js\":\"f84ac6f0195a03f4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewers.js\":\"73510e4b84a20a4d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewersFacet.js\":\"c8cdb26428387d57\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/pasteCapture.js\":\"ea94d005f7919030\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/resolver.js\":\"0adf213caa0d628a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/retryUploadsAction.js\":\"82cc822e43b0e010\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/storagePaths.js\":\"6a38907a23dd27a4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadDrain.js\":\"d1ab83c7b7db26b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadLaneStatus.js\":\"f84563e92222b333\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadReconcile.js\":\"148e163118838147\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadRecovery.js\":\"21f6467bbf14171c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadStore.js\":\"8774b7714ce56470\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/useAssetObjectUrl.js\":\"549fac5c28a9bb64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"07540fd99b36f401\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksViewSection.js\":\"44027b0f8fea27eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/facet.js\":\"a4c46913376670bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/index.js\":\"628607a0ac5a0566\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/prop.js\":\"50f1fbff41bdb5bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinkFilters.js\":\"c63d087ab2008020\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"6c346796e67bf469\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BlockEntry.js\":\"f82fdbcbe9b2770e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/LinkedReferences.js\":\"37a59a566be7c036\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"dc5a180e813a84a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dailyNoteDefaults.js\":\"3f3bf7d8ee2876f3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dataExtension.js\":\"3d91fb6f9cd10766\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/edgeExclusions.js\":\"ffa7663c7d95fa29\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/filterProperty.js\":\"b6e72350f93497e8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/index.js\":\"c676bdea716ecb99\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"63d7c1baeeb87e3f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/applies.js\":\"9d44e87df9d0b99c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/countQuery.js\":\"ba932f4299a54746\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/expansionStore.js\":\"e2eb3736c2294e72\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/index.js\":\"aa60f8241b97a35c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"cc15197b27d84433\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/presentationInvalidation.js\":\"0e1b8e914c5f1ffe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyEditorOverride.js\":\"db9d955fb238379a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyFilter.js\":\"264778e24edd66ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/query.js\":\"d9ed0e0a9b2bc2b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/resolveFilter.js\":\"948f09629a0f1ddd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sourceBatch.js\":\"15325d4453383d21\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sources.js\":\"340d16fa58c6b53f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useBacklinks.js\":\"34ccce0249749440\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"6f2184b0ae73e9ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayCelebration.js\":\"9ea57f459660d7be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayOverlay.js\":\"2bbb23236e771e9f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/gate.js\":\"714c2d657e2f0288\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/index.js\":\"7103855833fdac74\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/wolfTheme.js\":\"c5f5d0f49b07c9ea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/BlockDragLayer.js\":\"8fd26b5c5863061f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dragController.js\":\"1677d47663c22f18\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dropTarget.js\":\"56c1a1dd0869b86b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/index.js\":\"0f9b9be5c86a1510\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/projection.js\":\"7341aafa9de74160\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/BlockMetaCard.js\":\"b6c1e0c35d6839c2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/index.js\":\"b51cf5c8052caa39\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/AddTagDialog.js\":\"0d4bcc91be093843\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"e9f7add0373a8fe7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/TagNameIssueHint.js\":\"5e533321cc5f2821\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/addTagAction.js\":\"88dbb43334336233\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/appendTag.js\":\"40bc3ee28c3f27b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/config.js\":\"b7ced06b49c94bd3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/dataExtension.js\":\"63bd0ebd426f4139\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/index.js\":\"e330e248cb0e319c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/propertyEditorOverride.js\":\"68384355b2b5c16c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbList.js\":\"b0e0da7a4d910f2c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"80a9cf270d1704b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/Breadcrumbs.js\":\"8438c57c4749b0c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"db9e975905563a8d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"03aef757a09b2ccf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/index.js\":\"e52779a0e444f257\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"3fb7f1dfca7855a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/CharacterCountItem.js\":\"6bcdffebc46884b7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/ProfilePropertyEditor.js\":\"3cb748df18785e67\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/actions.js\":\"ce8ff26f8ced90bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/blockType.js\":\"bd549aa5d8668ae0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/charCount.js\":\"198c5efe04717efd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/dataExtension.js\":\"01f998971fee9c44\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/index.js\":\"1173462d7f1fe639\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/profiles.js\":\"1870a05855602587\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/properties.js\":\"646d69b6d4fe65e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/subtree.js\":\"38091f9093764a1c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/textCounts.js\":\"ceaaf1b80c2ae52e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/colemak-keybindings/index.js\":\"3d8347864a8b8f1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/CommandPalette.js\":\"7eb32a6fb5457122\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/HeaderItem.js\":\"31af88d458131155\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/context.js\":\"e29435c0cf44f6ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/index.js\":\"9328e5f5547c221a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/selection.js\":\"6c6fff4dbf62d5c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/toggleStore.js\":\"c6cd633aa1c6294a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/useCommandPaletteActions.js\":\"14d045baa991fb31\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ContributorBadges.js\":\"328491c86f7c832a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ProfilePicture.js\":\"2db145599a635ce0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/author.js\":\"ea43d1ddef25859e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/codeMirrorExtensions.js\":\"c819ffcbab22ea07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/dataExtension.js\":\"7d61f81087c46947\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/index.js\":\"ca4e7af52589e8e8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/mentionAutocomplete.js\":\"7646f4323c2968b3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/processor.js\":\"10c30b277fe67cfb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/profiles.js\":\"9b4fbd83e3f28239\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/queries.js\":\"61813ba32f1cf545\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/schema.js\":\"5dbb958c607cf96a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/useCommentAuthor.js\":\"567d8f30aa9dd3ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"5f0def93ef659733\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/followOrigin.js\":\"525da06379cc5ac3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/index.js\":\"f2274daa88043ac4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"3a989725b14ab06a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"722613018526b645\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/CalendarGrid.js\":\"de8c847063b7801a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DailyNotePicker.js\":\"39f10335020fa746\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"40f3515f5435cb4b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateNavDecorator.js\":\"79cec5091fb5acd5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateScrubOverlay.js\":\"daf0c60649a795d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayPropertyControl.js\":\"9295647537c457dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2dff8e066c8d39dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/HeaderItem.js\":\"806506e3db52b758\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/ReschedulePicker.js\":\"020b8628c0de40d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/SpreadDatesDialog.js\":\"24d5c98512e82a0b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/actions.js\":\"6a456332a9a6298b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/blockDateAdapter.js\":\"4a838253675963bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/calendar.js\":\"321f31e5db372c5b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dailyNotes.js\":\"d7e703ed13f88463\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dataExtension.js\":\"e3c86a2a6bd34d23\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubActions.js\":\"51ab732f0bd3dec6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGesture.js\":\"3cad711eb218e8b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGestureActions.js\":\"82e153524197bb33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a824c90609dcd523\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayProperty.js\":\"5184ebea6b6e6fcb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"4993ea0b0c02582d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/deletionGuard.js\":\"bf21dea2959fdffa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dueQuery.js\":\"139419e20b63ec7a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/index.js\":\"1fff8447158229f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/landing.js\":\"5b30ccec0129156e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/localSchema.js\":\"279f9c153663faec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/referenceDateAdapter.js\":\"bd6a4490de1f7bfd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/rescheduleAction.js\":\"c990e28f24a9349d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/schema.js\":\"e3562c0bec0c191f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadBlockDates.js\":\"053ac88261e9b4a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadDatesAction.js\":\"bfe220d6c23eb14d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/today.js\":\"f0794592f39f8019\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"6eba94dbbb7a86f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"e0dcf88b2bdde4a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/audit.js\":\"3599273a0a5a85ac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditAction.js\":\"d033aef567572ff8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditRanges.js\":\"bbe4c7005a4b9a92\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/diagnosticsSource.js\":\"fc219327a935b5c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/divergenceScan.js\":\"f5730d3f5db4d459\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/index.js\":\"655bebecc5929732\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/propertyChildrenChecks.js\":\"84d748c6b159ca5a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/referencesMirror.js\":\"9872a0c79df02f88\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/rowJson.js\":\"6fa63ae88c7abf8c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/schedule.js\":\"23a199e25e93fad7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/store.js\":\"1ce687a4785f5b2f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/action.js\":\"5c8a8a358d7de9f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/index.js\":\"da169056ff06d0f1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/plugin.js\":\"fc0cc74afb369d97\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7b35019fa642683e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/actions.js\":\"315d22fd02000d23\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/changeMarker.js\":\"7f85ce5dd276092a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/diagnostics.js\":\"2c576978923385e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/fileSystemAccess.js\":\"ac299c3b7abe95fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/filenames.js\":\"195df763e7662176\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/index.js\":\"fda3d76541f69d94\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/mirror.js\":\"f0bb898dd03cb7ce\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runLock.js\":\"d79521f17affdf81\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runtimeHealth.js\":\"f04da006a4ac04ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/schedule.js\":\"b66b99a3b28f059b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/store.js\":\"1c1d1f3e9fa21569\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/index.js\":\"0228abda7fbc5503\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/themes.js\":\"7d50b1c1ebdc892d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/facet.js\":\"202ea8a70d7b7e7c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/useDiagnostics.js\":\"4e30f6859b9efc88\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/dismissals.js\":\"f4dbe124b0bbef6a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/index.js\":\"946aa7f764fb1073\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/status.js\":\"b4c7ca67305df9db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/store.js\":\"4a187895e5c2db1e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"0f51ee37f547c3db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsSettings.js\":\"15a5f7c7a2fa8c53\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/actions.js\":\"a16346bcde535ea0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/config.js\":\"3d7d4a953d1d8971\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/dataExtension.js\":\"47a72588a4bb3a61\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/effect.js\":\"17ba5b5f23c3202c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/index.js\":\"907d5dbd3b299266\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a57d7ef90213394e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/useToggleTree.js\":\"197a75505e7315ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/ExtractTypeDialog.js\":\"00b1c8c992249601\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"185a2b117785368b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/PropertyShapePicker.js\":\"2257d622cc44be68\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/action.js\":\"1321bbdc2606a17a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/index.js\":\"87e13a9d39f0e259\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/FindReplaceDialog.js\":\"15d5bf6b148d13b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/HeaderItem.js\":\"b300d2b3ed6ef40d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/dataExtension.js\":\"0c6ee8bf392545e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/index.js\":\"31b9c7c93bafcbc2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/search.js\":\"a8332ee3996c1714\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/toggleStore.js\":\"20aa5823c9920891\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/LocationPropertyEditor.js\":\"88217dc59dbab6a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/MapView.js\":\"2d1293ed1c1a944d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/blockTypes.js\":\"7b8d1fc199d1d448\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/codeMirrorExtensions.js\":\"413cd7ee88661c9a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/createOrFindPlace.js\":\"180d179456cccd2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/currentLocation.js\":\"d4434f8c4551b705\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/dataExtension.js\":\"cc3b01ccfeb2768c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/geoContentDecorator.js\":\"456f55a816daf845\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/googlePlacesClient.js\":\"d2cbbe9812e8d3f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/index.js\":\"e9813be01a4c0026\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/locationsPage.js\":\"337f661d0471fdac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/mapViewport.js\":\"1cf7691b46356f63\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/pickCurrentLocation.js\":\"dab8200ac24a4039\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeAutocomplete.js\":\"8c482ff3e1a4d23f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeNameCollision.js\":\"98dce143fdbd5c87\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/properties.js\":\"4e63b4b279b70252\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/propertyEditorOverrides.js\":\"933b6795e35e7ea2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/query.js\":\"6b7a4951bcb8be74\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/usePlaceSearch.js\":\"1c53b446891be8b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"34969f750bc5c237\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"8a185e4bbb3464c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"7a26f7d3f86d0e0e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/config.js\":\"15f027e6f99eafed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/dataExtension.js\":\"08c7387911ca6d9f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/facet.js\":\"aecf1d5aa2e7db15\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/grouping.js\":\"6c6dbde3542cc912\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/index.js\":\"8038ade0d80c27bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"135eeffcc8e11ec2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/query.js\":\"ad41b8fa3d3592dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/resolveConfig.js\":\"2231b09d10606ce6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"326a912eab99170a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"b4455f61eaf174a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlDocumentContent.js\":\"bb1a2a4598b6df90\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlFrame.js\":\"8264dc6a723af287\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/actions.js\":\"075fa8817194a132\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/blockType.js\":\"000218beb3924681\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/confirmRunScripts.js\":\"3599a229629ac5ad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/dataExtension.js\":\"c544754c0018294e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameAnnotations.js\":\"5e5e10d2278013d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameDocument.js\":\"8809972d69b2233c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameTheme.js\":\"08cbd1e49d4d18a6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/index.js\":\"4f048b0994769221\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/scriptConsent.js\":\"ff4c4afce9f458e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/sourceMap.js\":\"d8f52bfafb6158d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/useDocumentScripts.js\":\"0c239a5d718e878b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/index.js\":\"a5391ddc8b78c6bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/record.js\":\"4c49eab81ad75962\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/recordStore.js\":\"f5ff7c026cdc214c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/responsiveness.js\":\"3e1003354c01011c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/schedule.js\":\"b43a3cced56dfc22\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/sessionContext.js\":\"eaa3ebde983094ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"9096ec137bcdfc1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"91376a4d1b5f38ac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/actions.js\":\"0de43f6eee93d680\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/config.js\":\"d71bce483e64e2e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/dataExtension.js\":\"71663b2ce1d03d6d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/effect.js\":\"b3ca3866cd18e88b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/index.js\":\"23cd94779ca7b17f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/keyCapture.js\":\"5a1662cf7c210302\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/overrideStore.js\":\"3ad3d5f4c7212b9d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"3e1b8b8d8348a40b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/HeaderItem.js\":\"4f0f2180f71e82b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/LeftSidebar.js\":\"c945116366e0973e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/actions.js\":\"3dd07527612c919c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/facet.js\":\"b4a30450556a2ebe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/index.js\":\"b72816869e7b83db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/shortcuts.js\":\"f9e8d5d1a7058028\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/toggleStore.js\":\"466e01b5a1144fcc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/MergePicker.js\":\"2af227c1c388b029\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/index.js\":\"e8d1b3aa7768b259\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/mergeAction.js\":\"1a74c9bd308a57ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/strategy.js\":\"8063deee702f92ef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/Button.js\":\"3bc870b4046d6d06\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"fd41005ec0eaf142\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/defaultItems.js\":\"4dcd11ddc39df0f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/facet.js\":\"f106d820055e114e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/index.js\":\"e2b44d26da215f5b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"62ad1da10a020676\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/actions.js\":\"17584f43e6864800\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a11361b0d2054e5f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/facet.js\":\"915d173d8aaffc65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/index.js\":\"8ce64acad209e7e5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/MoveDestinationPicker.js\":\"0df2335ea0a46280\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/blockSubtreeMembership.js\":\"9e8a72d6bc18db66\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/contextMenuItem.js\":\"507c30a11fe104c6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/index.js\":\"b7a890544e392dbf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveAction.js\":\"19a6727410790a50\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveBlocks.js\":\"0aa7685f37a78018\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/selectionAfterMove.js\":\"28b321b5912a9cdc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/TutorialBanner.js\":\"9741ae7fe177b820\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/action.js\":\"d3c2d714cb74b982\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/bannerDismissal.js\":\"2d751e836a3f6317\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/documents/cheatSheet.js\":\"7f5f5b7bc609dea4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/index.js\":\"bd1226aebaa9c310\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/keys.js\":\"4480b92fb8bd9e4f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/landing.js\":\"e176a87274e244ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/outline.js\":\"c4e7950fec4d28ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/seed.js\":\"cdc52beae10bde98\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/PerfTrendDialog.js\":\"60208f09b02a94b1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/analyze.js\":\"f997cdb219fa9fab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/diagnosticsSource.js\":\"99e79ff620892a83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/index.js\":\"b3c69da6ec5f0c8b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/load.js\":\"6d241b2ddaa921c4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/monitorRun.js\":\"5afe83647cff6a3d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/schedule.js\":\"f8c8fe487e162309\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/series.js\":\"79f80f11c025fdc5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/store.js\":\"52128ab450552692\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/trendAction.js\":\"5a399b026cf539d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/verdict.js\":\"5c63ef72a569e3b0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/clickToEditAction.js\":\"f6fcb26b09ced9fe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/index.js\":\"21959ce6ceddd482\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/interactions.js\":\"394dcee0feff9165\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c3675bd39919856e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGate.js\":\"13cec6f2c1159561\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGateDialog.js\":\"0332a4a0c7f5cd16\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/action.js\":\"fa00b4823a3c7ddc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/index.js\":\"dd494a09da399333\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/localRunMessage.js\":\"4efab736b27e4fc7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/plugin.js\":\"0f81a5b2de1a2be1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/progressReport.js\":\"83aaa92824c5ecb4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/sweepProgress.js\":\"2ade1ccd01f4cbbb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/FieldRowRenderer.js\":\"ec68396a3ab28813\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/ValueRowRenderer.js\":\"f01eb9f4abd5cb06\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/actions.js\":\"7a4ab1bd3b2c706b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/autocomplete.js\":\"d4aa95b29bc551e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/fieldRow.js\":\"2485e2de7db88fd0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/index.js\":\"a7be19af09416361\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/referenceWarning.js\":\"57a51404962224e5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueAutocomplete.js\":\"01ad40fc06cc4611\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueSchema.js\":\"534ad01d76377c95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/HeaderItem.js\":\"3aadf0d76066b351\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/QuickFind.js\":\"4c215425394f909f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/index.js\":\"271a66a3284db872\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/recents.js\":\"19d0a90f0c218fea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/resultItems.js\":\"2e26714ee24099b1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/selection.js\":\"4110ea18bef23955\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/toggleStore.js\":\"ee463d39c7c1bb08\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/HeaderItem.js\":\"2d819f8086472c0a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/RecentsPageBlockRenderer.js\":\"967586e184f70e40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/grouping.js\":\"700ce71566e58003\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/index.js\":\"9b88528d92db7acd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/target.js\":\"fd195afbc52bc55b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/codeMirrorExtensions.js\":\"93d5f30f5d87a963\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/contentPrefill.js\":\"02c1e545f71f90c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/dataExtension.js\":\"d2f9999d6fa44bc5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/index.js\":\"8525d3113938dc5a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"f648d993e114a765\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/invalidation.js\":\"39421feabe5ff6b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/localSchema.js\":\"b2c8326d7e4c4a2f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/index.js\":\"f41dea18dc3ae348\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c2d875771ba0747c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/index.js\":\"93594e95b1db89a3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/referenceNode.js\":\"9b30dd2c5446bffd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/remark-reference-occurrences.js\":\"8dbc750fe7f28700\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"d9e34b238a30b538\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/index.js\":\"d0f48c502a51440e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"4cb1a73538675bb4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"dd991de5b8d9e35b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/mergeRetargetProcessor.js\":\"e4e82195f23da812\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/parseFence.js\":\"e01be3e7f0e40c5a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceParser.js\":\"64d909c593142a55\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceProjection.js\":\"4ca96858b09aa5aa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referencesProcessor.js\":\"03d9338275e1cf23\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/renameProcessor.js\":\"205c7fdf5c4971d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/spanReplacement.js\":\"4f5ff25de507da7d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/htmlToOutline.js\":\"ee5a792b9e8808da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/index.js\":\"d2297d51a2536bde\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3de2eb7211a8c78e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/pasteDecision.js\":\"6d22a5dc73b798d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/action.js\":\"275d449f22ce6821\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/blockIds.js\":\"1307d72de857a3da\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/content.js\":\"3a40bca40b906efd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/effect.js\":\"f6f0e30a021c163c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/ids.js\":\"688b8c5dc01f27bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/import.js\":\"116dbb324113bde3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/index.js\":\"b923d4dde2ede862\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plan.js\":\"1fe9c29e66da181d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plugin.js\":\"3c036c80ff805eee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/promotion.js\":\"e029741a51975aa7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/properties.js\":\"a362ce0eb10e290e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/references.js\":\"d43ec35019fb1e13\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/report.js\":\"8545a1b28e36adf0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/roamMemo.js\":\"c1ea91cef66bac34\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/runtime.js\":\"8a332557833a6d2b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/schemaReconciliation.js\":\"5608bdf699b7b1dd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/srsMarkers.js\":\"9ea4cb9f3520e758\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/todo.js\":\"16cd72a7ef6c1753\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/typeCandidates.js\":\"081c3b91749c4655\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/types.js\":\"16bd7bb42623bf7e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/index.js\":\"3b6bf9ed8f7edd27\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/store.js\":\"a632790908110a8a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/HeaderItem.js\":\"067f37451c8be5c6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"9e211ea1c6e7d520\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/index.js\":\"6dc5bb154057e68f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/model.js\":\"789ddd6541fc9d4d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/toggleStore.js\":\"3e4c7e34cd7ff70a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/useKeyInspector.js\":\"5ffd96332b49dedc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"3e376b2806348b57\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/ShellDecorator.js\":\"7128eacacbf1848a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/actions.js\":\"37aebc5f7bcd0c5f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/exclusionsFacet.js\":\"06cdd60331b1c6f1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/index.js\":\"3130b6418564bcea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/shell.js\":\"e78d6fa6c9a9278c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/surface.js\":\"1286d7404bca0cec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/walker.js\":\"ebb5136d88517342\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/RescheduleToast.js\":\"90d44c25116357ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/dataExtension.js\":\"5bac91a0f2e20004\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/index.js\":\"28634687f8e8faa2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/indicator.js\":\"5b01107c47b684fe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/moveSrsState.js\":\"4de0b505c35cc7c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"7b9fbfdd11387ef7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/scheduler.js\":\"5056cc99417061e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/schema.js\":\"8b464c09e7affe2f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"acc8f07f2134bd65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsClipboard.js\":\"4e5d19c7965d114c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"76fd07707878044f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b0eac70320a11a0c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DeckPicker.js\":\"ec013085f1b28bf7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewControls.js\":\"4b8f5a43220af416\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewDeckRenderer.js\":\"a5e7386e2610d282\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewSession.js\":\"f5b2c89cd98bbb66\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/actions.js\":\"9bb13048f94165c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/archive.js\":\"52ccdadd4ade2016\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dataExtension.js\":\"50fa2c19b6934a26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/deck.js\":\"885654951ba11b32\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dueQuery.js\":\"d9ae3dd6b4a1bb30\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/gradeDecision.js\":\"792e086a912cb013\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/index.js\":\"75f3ed6e1674a2d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/keyHints.js\":\"007d484a79828056\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewCardLayout.js\":\"f98bbf69cf3851d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewProgress.js\":\"47d5f872bae1cb14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/schema.js\":\"9048b92ad74daae1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/useDueCards.js\":\"45c63616ed61b98b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/index.js\":\"5601ae7c81fd6fef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/record.js\":\"768b62d4468807bc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/index.js\":\"6dde4d2377bbef9e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/persistenceStatus.js\":\"176f32d5ec4ca42f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/requestAction.js\":\"f87230e9d7981bfe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/TypeChipsDecorator.js\":\"59488975b2323dd5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/codeMirrorExtensions.js\":\"4811516a6fc64e64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/index.js\":\"2ad8971cdcefbae8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/typeAutocomplete.js\":\"fbe4de83217542e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"f4e032f6e81ff457\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/actions.js\":\"f480a0f0657b6ad6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/anchor.js\":\"6042b513e9aaee4f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/events.js\":\"5c23ac51600acbbf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/gestureActions.js\":\"289767cee582c483\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/index.js\":\"5d9c85f7cfc4e139\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3691c5edfbed703e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/collect.js\":\"08ac854d254bb478\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/index.js\":\"03968c8c1677d917\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/record.js\":\"975c179d8bc7da40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/RejectionDialog.js\":\"2c241c76662fe42d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/SystemStatusHeaderItem.js\":\"59ed74b6a64c1ea9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/index.js\":\"51fc28933b756b04\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/model.js\":\"3529056a984f5758\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/queueCounts.js\":\"0e61f2aafaec08a6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rejectedHelpers.js\":\"fd79d7dc8255305b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rematerializeAction.js\":\"db1892209202b8eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/useHysteresis.js\":\"542ef3ae4986c0fe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/ColumnHeaders.js\":\"df68cb42f5b9b507\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/QueryUi.js\":\"96b5755e08d189e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/TableLayout.js\":\"8b20de17f7629020\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/actions.js\":\"f9105797ca887c8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/cellEdits.js\":\"2f3a2e1cc2f4e1bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/childrenViews.js\":\"10049c8f49564630\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/columns.js\":\"77fe4d283924cc64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/controller.js\":\"e6468af85c0cbc2e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/convert.js\":\"19200db2b85d5c47\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/dataExtension.js\":\"70b1aee9730ebd08\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/index.js\":\"2bda42f058d92b99\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/keys.js\":\"6ab437744c7140d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/model.js\":\"294cb45eb2effc21\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/QueryText.js\":\"d9aa721305efe9b3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/backfill.js\":\"9719e976d7f6cab3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/completion.js\":\"ba95cfadd9182e4b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/format.js\":\"9a77756fffa1000e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/parse.js\":\"25afd09d431741c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/queryValue.js\":\"fcea0a96fe1bf1fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/registrations.js\":\"a7e32bd0c6232c49\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/source.js\":\"6a70d051cbada72f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/registry.js\":\"e961122e49c86249\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowGutter.js\":\"92fa2f04007f1e52\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowVerbs.js\":\"bc0e18c2773845cd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/schema.js\":\"db3804d3497b2060\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/sort.js\":\"bc35cf2270ad0c58\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/effect.js\":\"41642cad28403727\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/index.js\":\"b88f4aaa6ca472e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/theme.js\":\"905000f991d276d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/actions.js\":\"adf8cc4e50241380\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/dataExtension.js\":\"d549aeeb50eb41c6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/index.js\":\"ef6d5b54fad1c6d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/schema.js\":\"19feffbdcda0ac36\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0a935edc4971257f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/actions.js\":\"bba6d18d225ebb37\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/defaultItems.js\":\"0c34cabf91669b53\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/facet.js\":\"06e705b9250a5dbd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/holdRecognizer.js\":\"7501cb86a34161f6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/index.js\":\"4e4d7913095ebe88\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/UpdateIndicator.js\":\"fc2a708dc4586228\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/index.js\":\"09c9f541e01b80c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/loadTimes.js\":\"76928810f42660b5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoNotesRenderer.js\":\"467b90058d85f6ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoPlayerRenderer.js\":\"20d5612ce7d3634d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoTimeStamp.js\":\"a69793754d562f1c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/actions.js\":\"990cfbe581c91143\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/index.js\":\"895d87f0739f6ec9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/markdown.js\":\"f19a33b3f1275414\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/notes.js\":\"40f705df5424f765\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/registry.js\":\"5b5a29889dfbd8bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/remark-timestamps.js\":\"888c70c8041c38b0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/view.js\":\"d6823f371cbd5a83\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/LinkHints.js\":\"8aa193d37b7b876c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/index.js\":\"a85de54803a47908\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/model.js\":\"6a38ca45cf115b81\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/settings.js\":\"3e32111e93b3f67a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/actions.js\":\"dd19bd86b7c9d032\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/index.js\":\"81c2839504ec5ae5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/interactions.js\":\"e96b6f1ca615e66f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/workspace-header/index.js\":\"a28eb8ee159beeeb\",\"/knowledge-medium/pr-preview/pr-507/src/registerServiceWorker.js\":\"b8927968cd6c43e3\",\"/knowledge-medium/pr-preview/pr-507/src/requestPersistentStorage.js\":\"27775c23cabab809\",\"/knowledge-medium/pr-preview/pr-507/src/services/authRequestDeadline.js\":\"93234a102186754f\",\"/knowledge-medium/pr-preview/pr-507/src/services/authStorage.js\":\"aa5d5137ef8c4f0f\",\"/knowledge-medium/pr-preview/pr-507/src/services/powersync.js\":\"38fca1af2ce9bc6a\",\"/knowledge-medium/pr-preview/pr-507/src/services/supabase.js\":\"8975eca8b9e7f306\",\"/knowledge-medium/pr-preview/pr-507/src/services/uploadErrorClassifier.js\":\"a52b5946f61b748c\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/ActiveContexts.js\":\"d03cfb2a9e8a286f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/HotkeyReconciler.js\":\"5635c6dbd9cd439b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/WipeLocalDataDialog.js\":\"53dc22cc4b7332bb\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionDispatch.js\":\"745ae30e050dbf66\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionKeyHints.js\":\"25ee5c68e966e996\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionRefItems.js\":\"4d4a2c242f2f8bfa\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/applyKeybindingOverrides.js\":\"d811abe34be478af\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockActions.js\":\"b1d4f87e4001144d\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockMergeGesture.js\":\"a96b85a1b810c5c4\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/canonicalizeChord.js\":\"4a6ac8114aad1e6f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultContexts.js\":\"ea8ea3cf57c20c9f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultShortcuts.js\":\"cc7d1e4384fc8bfc\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/effectiveActions.js\":\"5708a5706637eafc\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/formatChord.js\":\"00723835ecc6b43a\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureAction.js\":\"a841afa50c64a7d2\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureBinding.js\":\"1608a46ff794844a\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/holdRegistry.js\":\"ef5b3e621494eb52\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingConflicts.js\":\"87bf0d9480fe7e5a\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingOverrides.js\":\"65d75a5e8555a82b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/pointerAction.js\":\"216ec1810660c372\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/resolve.js\":\"937ea6fafcf78d25\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/runAction.js\":\"01600e2d33a59f4c\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/sequenceMatcher.js\":\"a5dcebd0caa64fe4\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/types.js\":\"d903f3481c05f692\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionContext.js\":\"cdee10878692f52b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionDiscovery.js\":\"dbb0af2ae9121d5c\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/utils.js\":\"39e0771ddd0bf023\",\"/knowledge-medium/pr-preview/pr-507/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-507/src/sw/bootStore.js\":\"24b7bdc07a75c4fe\",\"/knowledge-medium/pr-preview/pr-507/src/sw/previewDatabases.js\":\"54c2534d91405d6a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/byteTransform.js\":\"1532547a83b2ccc1\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/attachmentCleaner.js\":\"26854ed42b5bceaa\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/attachmentParts.js\":\"9dce07a352753239\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleParts.js\":\"ba9024bf127c9ac1\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleRecord.js\":\"ccc5f85176b73053\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/manifest.js\":\"db71fd1ad9ae97d3\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/takeBundle.js\":\"57a676ddd3f83237\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/verifyBundle.js\":\"1b905dbe18e22bb0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/cleaningStage.js\":\"78ccf4093f54d7a8\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionKey.js\":\"7349c504c03f4137\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionServer.js\":\"a6ac6b3829ddcc22\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flip.js\":\"ae1be8f0bef7a1f1\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flipAttempts.js\":\"d9e089eefa4d591b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/pages.js\":\"5344ad5635b8c1eb\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/preflight.js\":\"5845fcf446ea2091\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/reseal.js\":\"933801c1e20acc3f\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runConversion.js\":\"adb68fdd8adf8af0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runLock.js\":\"f206d0f9b882ab04\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealing.js\":\"440ced379a3ea563\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealingStage.js\":\"526372aaef9d0cae\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/stage.js\":\"fc1f984e496de712\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/verifyReseal.js\":\"217425437b2fc101\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aad.js\":\"bfda1f2f4ad6e3e0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aead.js\":\"332907db836b853b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base32.js\":\"add95318d494b4d5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base64url.js\":\"8a59d4375627a29e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/binaryEnvelope.js\":\"874896b4fd235bda\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/byteAead.js\":\"5b7823a60fadbb10\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/canary.js\":\"41587082afff1a57\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentHash.js\":\"ba61d7ff0b8c0f70\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentKey.js\":\"454291735eb3988d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/derivedIdNamespace.js\":\"579421ede4eba600\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/envelope.js\":\"b92b8d2707501e6c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/hex.js\":\"18783514f0cc917e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/sha256Hex.js\":\"07807ca7305b7a34\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/workspaceKey.js\":\"f60a6f024db65ce4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/conversionState.js\":\"a4204074e610700f\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/createEncryptedWorkspace.js\":\"840511a2844b1008\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/pastedKey.js\":\"f329722e876224e5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"081ef50fed68c27d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/upgradeWorkspacePin.js\":\"5bedee2cf5bff532\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/keyStore.js\":\"678e998fa6e24f5b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/mintWorkspaceKey.js\":\"3e10e7fe5192058a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/modePin.js\":\"a7a27462b019c52e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/openWorkspaceKeys.js\":\"9431dd7d8987983c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolveWorkspaceEntry.js\":\"00691b7f81f24d28\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolver.js\":\"ec727042a11fabad\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/workspaceAccess.js\":\"52c10920153d7772\",\"/knowledge-medium/pr-preview/pr-507/src/sync/transform.js\":\"f5a97c8a62b698cc\",\"/knowledge-medium/pr-preview/pr-507/src/themeBootDefaults.js\":\"c868a9cb1538fb6c\",\"/knowledge-medium/pr-preview/pr-507/src/types.js\":\"8a0467c970f5a31c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/ClientLocalSettings.js\":\"b5cea8b4996decbf\",\"/knowledge-medium/pr-preview/pr-507/src/utils/abortableSleep.js\":\"2b5cd95e95919928\",\"/knowledge-medium/pr-preview/pr-507/src/utils/array.js\":\"8a873f8221b8799e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/backlinkAutocomplete.js\":\"668f1f233cd5b142\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockCrumbs.js\":\"3e5b21fcfe7ebea5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockrefAutocomplete.js\":\"3fc620c3c0c195f1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/cadencedIdleJob.js\":\"099bfdb6c1694653\",\"/knowledge-medium/pr-preview/pr-507/src/utils/callbackSet.js\":\"3d614c7ca92a8d02\",\"/knowledge-medium/pr-preview/pr-507/src/utils/clientId.js\":\"31d2363b7e19f9d1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirror.js\":\"677c9bc23fe1e1c6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirrorCompletion.js\":\"90182e91961537d8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/copy.js\":\"d81a5557658b696c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/crc32.js\":\"04df2f11b311173a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dailyPage.js\":\"1724ef033b44375c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensics.js\":\"9e9c40cbde97daf5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensicsHooks.js\":\"c8a1d2da2df807a7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/deleteBlockThroughUi.js\":\"456d48749d8f8ab3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dialogs.js\":\"0c7ec76880c0de7f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dom.js\":\"4dc54b0d5e7b6ad5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/downloadBlob.js\":\"2f50addb9c81a092\",\"/knowledge-medium/pr-preview/pr-507/src/utils/drawnWalk.js\":\"02f9c8591aa9cc06\",\"/knowledge-medium/pr-preview/pr-507/src/utils/exportSqliteDb.js\":\"0072d1b56e0c27f1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fileSystemAccess.js\":\"81de73a1bbd1f44a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/flipSlide.js\":\"ef1d55ff256760b0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fnv1a.js\":\"acefc94aff0ca72a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/formatBytes.js\":\"37552a0483a861de\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fuzzyRank.js\":\"11ae1543d8f997e2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idbKeyedStore.js\":\"4f52cbe1fc1bf4a8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idleCallbackPolyfill.js\":\"014c72865e24763b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardAwareScroll.js\":\"06818291066f9160\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardViewport.js\":\"aef1d87454e67020\",\"/knowledge-medium/pr-preview/pr-507/src/utils/lastWorkspace.js\":\"81efab72445a4e03\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutColumns.js\":\"56038bbcb197d328\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionDom.js\":\"7a06525c9b0c70cf\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionId.js\":\"46248100ebce14a1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkClickGestures.js\":\"9036012b77dde5ba\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkTargetAutocomplete.js\":\"6687e4595b4030f3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbCorruption.js\":\"d175eadef3694b2a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbRecovery.js\":\"7d218f71d9064f8f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/markdownParser.js\":\"9b889be8113a9967\",\"/knowledge-medium/pr-preview/pr-507/src/utils/memoize.js\":\"c0f16d8012b568e1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameFieldCommit.js\":\"0626e2c68e19a09c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameList.js\":\"5e66958f9a78ee03\",\"/knowledge-medium/pr-preview/pr-507/src/utils/navigation.js\":\"bb2e34cf53e82c9b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/omnilinerNamespace.js\":\"89614975f99e1f56\",\"/knowledge-medium/pr-preview/pr-507/src/utils/opfsPageScan.js\":\"9ecc04a7df5889c9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelClearance.js\":\"782d0dd9075ba651\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelHistory.js\":\"e5d03ec92757db8f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLanes.js\":\"fcd0544d018c98ee\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLayoutProjection.js\":\"c158732eed2788ef\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelScrollAnchor.js\":\"e1bfa0de5ea35884\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelUrlFlags.js\":\"4356b7fefe8cbf22\",\"/knowledge-medium/pr-preview/pr-507/src/utils/platform.js\":\"01f031a69213b4e7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/pluralize.js\":\"73f7747d276c5e0d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyCreation.js\":\"40fd92e18f7d8dc7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyNavigation.js\":\"33ee492175ab70a8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyValueContext.js\":\"b1651447bd40577a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/react.js\":\"bc2f763ae7593d56\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeDate.js\":\"6c13491eb5ed4bd6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeTime.js\":\"93cd877f12e0ae2a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/renderScope.js\":\"3b51716f55419548\",\"/knowledge-medium/pr-preview/pr-507/src/utils/resolvedThenable.js\":\"118edf4fe348fa02\",\"/knowledge-medium/pr-preview/pr-507/src/utils/routing.js\":\"a9e31a10072d6426\",\"/knowledge-medium/pr-preview/pr-507/src/utils/safeMode.js\":\"66cdbabbdf9e4bef\",\"/knowledge-medium/pr-preview/pr-507/src/utils/scheduleIdle.js\":\"166999b23e0bf8d8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/screenWakeLock.js\":\"91306cc02ea9e68a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/selection.js\":\"8a57ec92f0de72d7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/softKeyboardGrab.js\":\"27716e477cfda70f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/startupTimeline.js\":\"27f904c46391b17a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/state.js\":\"87a9e9784314f28f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/string.js\":\"8b1013d3b7c76b6c\",\"/knowledge-medium/pr-preview/pr-507/src/utils/surfaceZoom.js\":\"6d4553c5e04a06d0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-507/src/utils/time.js\":\"83967ea1dc60acd3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toast.js\":\"4425f1afa35cf068\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toggleStore.js\":\"7e5d1f3dbace7742\",\"/knowledge-medium/pr-preview/pr-507/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/untilStopped.js\":\"bd6db509feba560a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/userActivity.js\":\"20b1071317d21558\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewTransition.js\":\"c802f9cba5062c2e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewport.js\":\"31ee23ca0327f702\",\"/knowledge-medium/pr-preview/pr-507/src/utils/webLock.js\":\"b7b479adbb4790a9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceRecovery.js\":\"d44dccc603d1035b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceSnapshotStore.js\":\"a0a1adbb90958a41\",\"/knowledge-medium/pr-preview/pr-507/src/utils/zipArchive.js\":\"c081ce9682ceb65e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-compiler-runtime.js\":\"6b2d260eb1cbadcb\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-client.js\":\"0222a6bb4502e50f\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server-edge.js\":\"61f0b546b4338092\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server.js\":\"8ada9ad35c15bca4\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static-edge.js\":\"e89c1fa106132b05\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static.js\":\"12f2499fb16d7f89\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-test-utils.js\":\"7c11273047d34532\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom.js\":\"bb389dffdbace16a\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-runtime.js\":\"cca03c3a0f72ab64\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react.js\":\"c62c2f1ed1e35154\",\"/knowledge-medium/pr-preview/pr-507/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

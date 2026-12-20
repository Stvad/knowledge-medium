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
		buildId: "5a6c2679821b-f21c52bd",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/\":\"c457691d1098418c\",\"/knowledge-medium/pr-preview/pr-507/index.html\":\"c457691d1098418c\",\"/knowledge-medium/pr-preview/pr-507/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/pr-preview/pr-507/assets/FacadeVFS-HlBkoPE1.js\":\"abb1fc60e8d0bf15\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSCoopSyncVFS-BTxNXBoo.js\":\"41a5fdeac495a17f\",\"/knowledge-medium/pr-preview/pr-507/assets/OPFSWriteAheadVFS-CiVRkXPy.js\":\"e30249401df66dab\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-3vra9t17.js\":\"740d30edb5d23e9d\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/assets/wa-sqlite-async-BF_A8o3p.js\":\"eb53fe0dd39816f5\",\"/knowledge-medium/pr-preview/pr-507/assets/worker-D2wkgaAM.js\":\"e9357fa44c821009\",\"/knowledge-medium/pr-preview/pr-507/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/pr-preview/pr-507/chunks/app-BXmJtf62.js\":\"5fe9e04dde8992cd\",\"/knowledge-medium/pr-preview/pr-507/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/pr-preview/pr-507/index.js\":\"1f5ada28be8b791c\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-507/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-507/assets/AccessHandlePoolVFS-v-tOVLKz.js\":\"1408a28d40bf4678\",\"/knowledge-medium/pr-preview/pr-507/assets/IDBBatchAtomicVFS-B8J4oErg.js\":\"30e4e14c34f3cb63\",\"/knowledge-medium/pr-preview/pr-507/assets/MemoryVFS-DCZHqwuS.js\":\"03ed463a3841b6e7\",\"/knowledge-medium/pr-preview/pr-507/assets/SimpleOpfsFileSystem-B8BMz0-w.js\":\"e3d14b9ebf53aa14\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-IePrUDTr.js\":\"49289f3ec1984af1\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-Bc57w5F3.js\":\"3270a120332d0595\",\"/knowledge-medium/pr-preview/pr-507/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/pr-preview/pr-507/chunks/AccessHandlePoolVFS-CCSpwIVP.js\":\"4f79afb0d6d2f6cc\",\"/knowledge-medium/pr-preview/pr-507/chunks/FacadeVFS-exNbSiMi.js\":\"d9c50b9ee68b0c82\",\"/knowledge-medium/pr-preview/pr-507/chunks/IDBBatchAtomicVFS-Ce2Cc88y.js\":\"45f38516e7c817ff\",\"/knowledge-medium/pr-preview/pr-507/chunks/MemoryVFS-C-wWLfZI.js\":\"fd51b62102b8a2e2\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSCoopSyncVFS-DkxowEv2.js\":\"d37ac6474c3b4ed1\",\"/knowledge-medium/pr-preview/pr-507/chunks/OPFSWriteAheadVFS-BNRKQalF.js\":\"0cf99f7be22274e4\",\"/knowledge-medium/pr-preview/pr-507/chunks/Preview-pHYAVCn-.js\":\"19e8a9b33c3fcb1f\",\"/knowledge-medium/pr-preview/pr-507/chunks/SimpleOpfsFileSystem-X8Vhz1Ib.js\":\"f922b59bcb2e2090\",\"/knowledge-medium/pr-preview/pr-507/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/pr-preview/pr-507/chunks/card-8UTNcPQk.js\":\"bb9b9ea3fb6e8cca\",\"/knowledge-medium/pr-preview/pr-507/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/pr-preview/pr-507/chunks/dist-D6g-6Bvn.js\":\"3933c0dff4365ef0\",\"/knowledge-medium/pr-preview/pr-507/chunks/freezeExtensionImports-CVNDL_nU.js\":\"02cd7ca2e3ddfff1\",\"/knowledge-medium/pr-preview/pr-507/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/pr-preview/pr-507/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-BJGWO551.js\":\"2b416d0d58700909\",\"/knowledge-medium/pr-preview/pr-507/chunks/mc-wa-sqlite-async-eqGwUt44.js\":\"29e1dded544d723e\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BUYc39n3.js\":\"d2535bbee05af4bf\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BgA-VnPu.js\":\"1aec024f6afc3090\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-BoTGbQ0S.js\":\"5aafa17a276065de\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-C-e-P5Pf.js\":\"1a7fc1027cd6e642\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-CZTWAzYF.js\":\"5f6d9ad0a41ae043\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DAFIwP00.js\":\"c2f87f3cc71882b0\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-DX1D2YbY.js\":\"066dab1e9dfbe187\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server-legacy.browser.production-IeKngLJg.js\":\"1483aece6f99e728\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.browser.production-BTqocR4w.js\":\"e59b0cc3f8f7d1d4\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-dom-server.edge.production-MGEQxZQ_.js\":\"1ab4b726992fab35\",\"/knowledge-medium/pr-preview/pr-507/chunks/react-mF-VD8SM.js\":\"773ce0801788d54f\",\"/knowledge-medium/pr-preview/pr-507/chunks/server.browser-DSUuQn9O.js\":\"b3d6ba2f3949aad5\",\"/knowledge-medium/pr-preview/pr-507/chunks/textarea-DDANeSy9.js\":\"a1ad5c6904d5d33a\",\"/knowledge-medium/pr-preview/pr-507/chunks/ui-DUxF7X_S.js\":\"9f5efc9779231028\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-CsXRlXYY.js\":\"8c5b5244a7062778\",\"/knowledge-medium/pr-preview/pr-507/chunks/wa-sqlite-async-Djy41Vm5.js\":\"943e86c20abb023e\",\"/knowledge-medium/pr-preview/pr-507/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/pr-preview/pr-507/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-507/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-507/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-507/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-507/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-507/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-507/src/App.js\":\"b12b4a97987499e5\",\"/knowledge-medium/pr-preview/pr-507/src/appUpdate.js\":\"5e5d464cd8b6745f\",\"/knowledge-medium/pr-preview/pr-507/src/appVersion.js\":\"8356093fb401416d\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/initialLayout.js\":\"f745a32c93c3df65\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/openWorkspaceData.js\":\"6dbc7a4a72ed295c\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/resolveWorkspace.js\":\"5a39602c9cd5d310\",\"/knowledge-medium/pr-preview/pr-507/src/bootstrap/workspaceBootstrap.js\":\"600e62ee906e39dd\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockComponent.js\":\"e05cd6b9bedeb8b6\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockCrumbs.js\":\"e72d9fda379f0b0f\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockEditor.js\":\"87c8883e0b8694d3\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockLoadingPlaceholder.js\":\"8f4343c8a40ccf1d\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockProperties.js\":\"1ae281ad55309452\",\"/knowledge-medium/pr-preview/pr-507/src/components/BlockSearchPicker.js\":\"a826104c47416b61\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConfirmBulkDeleteDialog.js\":\"9b7662038943448f\",\"/knowledge-medium/pr-preview/pr-507/src/components/ConsentDialog.js\":\"8ee3a02569cb52fe\",\"/knowledge-medium/pr-preview/pr-507/src/components/DividerHandle.js\":\"9d7779d2fe23cba0\",\"/knowledge-medium/pr-preview/pr-507/src/components/DraftEditor.js\":\"1cbe9b826e3c902f\",\"/knowledge-medium/pr-preview/pr-507/src/components/GutterPill.js\":\"6e747290a056d9e9\",\"/knowledge-medium/pr-preview/pr-507/src/components/Header.js\":\"19cf104383f0dd19\",\"/knowledge-medium/pr-preview/pr-507/src/components/LazyBlockComponent.js\":\"962cc35cb89a0fd3\",\"/knowledge-medium/pr-preview/pr-507/src/components/Login.js\":\"627a9c2b9b5f0b02\",\"/knowledge-medium/pr-preview/pr-507/src/components/SourceReview.js\":\"d035962eb5dcf611\",\"/knowledge-medium/pr-preview/pr-507/src/components/ZoomableSurface.js\":\"d0f06c88003354f1\",\"/knowledge-medium/pr-preview/pr-507/src/components/editModeKeepalive.js\":\"c5f0b598695af089\",\"/knowledge-medium/pr-preview/pr-507/src/components/hiddenCharacters.js\":\"a166fbbc880f6cbe\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyDisplay/PropertyDisplayScope.js\":\"203933fcb88766de\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"3bfae72600b83d41\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefPropertyEditor.js\":\"587e5cfe0ec76ffe\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/RefTargetTypePicker.js\":\"2e2c47b0715d7efa\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/SelectPropertyEditor.js\":\"94ddfe39308f8beb\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/TypesPropertyEditor.js\":\"512da97768198eed\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/defaults.js\":\"ae4df02ef3b2ec9f\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/kernelValuePresets.js\":\"a0b12815943f85de\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/selectablePresets.js\":\"925852c94c347917\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyEditors/typesPropertyUi.js\":\"7c844b6af10a28f4\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/AddPropertyForm.js\":\"2d7710b4dfa2cac8\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyPicker.js\":\"3ec08a2d50ccdf1e\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/PropertyRow.js\":\"b147465ee87f255b\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/Rows.js\":\"d1f021eed3769211\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/actions.js\":\"b9a29c15ab846d28\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/declarationOnly.js\":\"949fec9f20b639c9\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/layout.js\":\"ee5813006d1cd679\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/model.js\":\"17165b3dbd59e710\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapeUi.js\":\"8d5de1716a31529a\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/shapes.js\":\"ffdd5252c46ff394\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/usePropertyEditingActivation.js\":\"ad1b6500d9935507\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanel/visibility.js\":\"ed45ffe2816219d1\",\"/knowledge-medium/pr-preview/pr-507/src/components/propertyPanelSections.js\":\"e5d1714b013e29ea\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockEmbed.js\":\"cf8f199d581aff7b\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockLink.js\":\"9d00008ff93f7741\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/BlockRef.js\":\"b8a8f4f29f4315b8\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/CompactReferenceLink.js\":\"27eaceec9a54e9d3\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/ReferenceLink.js\":\"ead408bb7f2874ea\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuard.js\":\"309d64b83063a6a4\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/cycleGuardContext.js\":\"27e964b493d5061e\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/linkInteraction.js\":\"ea4178cd209f67e7\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/referenceLayout.js\":\"45a520b5e4c1c2d9\",\"/knowledge-medium/pr-preview/pr-507/src/components/references/useBlockRefAncestors.js\":\"5d825fa1931daac3\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockGutter.js\":\"52719f2964d2c4a4\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockInfoDialog.js\":\"534d84c910f81deb\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockReadText.js\":\"d8c4055990c41606\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BlockTypeBlockRenderer.js\":\"b037c0e62327d84b\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/BulletHoverCard.js\":\"11b4892158644841\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorContentRenderer.js\":\"ab7a3d70b1c2ef47\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"96ffad55edc7cb13\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ColumnResizeHandles.js\":\"2c55c0706d7745c3\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"ee23c15e58224612\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/DefaultBlockRenderer.js\":\"2f3a73dc9f7274cb\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/LayoutRenderer.js\":\"732ca856cbce4790\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MarkdownContentRenderer.js\":\"7cd44de331b45a47\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/MissingDataRenderer.js\":\"3c5cdf81bf94673c\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PanelRenderer.js\":\"3946227fbea835de\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/PropertySchemaBlockRenderer.js\":\"8525d495c5e389f8\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/TopLevelRenderer.js\":\"741a72b062a4abba\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockGutterMode.js\":\"ec7045f0639c388e\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/blockTitleText.js\":\"08d5afb8a9e13c17\",\"/knowledge-medium/pr-preview/pr-507/src/components/renderer/layoutRootContext.js\":\"845864be1b3e1b4d\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/TypeChip.js\":\"c6822f4532545525\",\"/knowledge-medium/pr-preview/pr-507/src/components/typeChip/chipStyle.js\":\"b16d989819704a50\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/anchored-floating.js\":\"a71bd0e46e47dd69\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/button.js\":\"2e9650c29f66083e\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/card.js\":\"17744b16ef8c21b8\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/checkbox.js\":\"249de1600d02d1af\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/collapsible.js\":\"74c4d0f73c3e6f3e\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/command.js\":\"69e09a33263cf90d\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/context-menu.js\":\"783d46d3bdc440a4\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dialog.js\":\"640ab5e99521502b\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/dropdown-menu.js\":\"c7c4faaeafed9a28\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/floating-listbox.js\":\"07834c738a69526b\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/index.js\":\"4faabd849b93be67\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/input.js\":\"26b4195844078bf1\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/kbd.js\":\"119b00c63f680de1\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/label.js\":\"a6e676a8605a44d4\",\"/knowledge-medium/pr-preview/pr-507/src/components/ui/textarea.js\":\"e0aaf566d5cc582e\",\"/knowledge-medium/pr-preview/pr-507/src/components/useEditModeYieldKeepalive.js\":\"ab576072dec23ebc\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/BootFallback.js\":\"c4a586389efac4a2\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/FocusedRowLazyMount.js\":\"5974fe687108d55f\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LazyViewportMount.js\":\"c2dc5f3edd0d63b8\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/LocalDbCorruptionFallback.js\":\"c3984bb476276631\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/error.js\":\"7da2b8d51b5eecf0\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/lazyMountRegistry.js\":\"57c475aeacd0611e\",\"/knowledge-medium/pr-preview/pr-507/src/components/util/suspense.js\":\"702c5a260bae18da\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/CreateWorkspaceDialog.js\":\"28d37bb7c5c54fda\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/PendingInvitations.js\":\"1e3eab2be1ebcded\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/SyncProgress.js\":\"d8a6397ae9fa09c5\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/UnlockProgress.js\":\"021710bee0c4ff81\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceKeyGate.js\":\"287857060efe6bcd\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSettingsDialog.js\":\"9c6fdaeed263dd6a\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSwitcher.js\":\"090bdef15f5ee673\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/WorkspaceSyncGate.js\":\"a9d545918b4bba9f\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlow.js\":\"793b4439f4ac2a5b\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/ConversionFlowHost.js\":\"0ba59f98f34538d1\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/EncryptionSection.js\":\"657ae5167726ca56\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/attachmentPrompts.js\":\"5ad0b939ff2917d6\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/bundleFolderPrompts.js\":\"58145b2a691d61f9\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowDeps.js\":\"8b8dde81ea3e91c5\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/conversionFlowStore.js\":\"8f221f5d126123e0\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/flowUi.js\":\"4ac5f3951179aa0e\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/conversion/useConversionRun.js\":\"6ebb2bead2cf1d8c\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/keyUi.js\":\"014db8b7032d6a94\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnKeyLoss.js\":\"d8c560904f60802b\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/useCloseOnServerE2ee.js\":\"3ea1dab7c5e8bdaf\",\"/knowledge-medium/pr-preview/pr-507/src/components/workspace/workspaceUnlocked.js\":\"ebf1c375cb9c9ebd\",\"/knowledge-medium/pr-preview/pr-507/src/context/backgroundSubtree.js\":\"99d0ded2d5c9a01c\",\"/knowledge-medium/pr-preview/pr-507/src/context/block.js\":\"225e0c7c2369f91d\",\"/knowledge-medium/pr-preview/pr-507/src/context/layoutWsContext.js\":\"43103094684ace82\",\"/knowledge-medium/pr-preview/pr-507/src/context/propertyDisplay.js\":\"4f97621d86741ce4\",\"/knowledge-medium/pr-preview/pr-507/src/context/repo.js\":\"92b3a40a09f98b57\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasClaim.js\":\"8cd0fb864e3a0e56\",\"/knowledge-medium/pr-preview/pr-507/src/data/aliasSeatNamespace.js\":\"db76063772c85778\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockData.js\":\"1051c980a331b662\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/blockType.js\":\"1692dc9c308383c0\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/changeScope.js\":\"4483e9fbb69387ff\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/codecs.js\":\"15e380e34bafcbe3\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/derivedData.js\":\"ee51174e3679bc1e\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/errors.js\":\"8ab48e5b8cc2ea9f\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/events.js\":\"8fa803baa7006ee5\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/handle.js\":\"0f50a1d075c125ca\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/index.js\":\"976b7939b4d9864f\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/mutator.js\":\"6117124c43e3b023\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/processor.js\":\"c4774d78d3361b88\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/propertySchema.js\":\"2c95805b396eccaf\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/query.js\":\"c4538f07513470cb\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/sameTxProcessor.js\":\"1cbfd25eac88ea74\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/schema.js\":\"0f50a1d075c125ca\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/tx.js\":\"0f50a1d075c125ca\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/typedBlockQuery.js\":\"a0e5aba51e981d25\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/user.js\":\"ed16f02042d4591a\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresetCore.js\":\"bdca01445c3cd3c3\",\"/knowledge-medium/pr-preview/pr-507/src/data/api/valuePresets.js\":\"ff3241d9cb1534cd\",\"/knowledge-medium/pr-preview/pr-507/src/data/attachmentCleanerIOVerb.js\":\"9b394af12f1510c0\",\"/knowledge-medium/pr-preview/pr-507/src/data/block.js\":\"bf1ec7171c436eb3\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockCache.js\":\"7cdc17da8ea6786c\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockId.js\":\"aea85c92794cef32\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockLiveness.js\":\"ac90c9c1dfb05433\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockMerge.js\":\"495f24c1226b781b\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockSchema.js\":\"5269abc5c94466df\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypeLookup.js\":\"24490e1283ce6e20\",\"/knowledge-medium/pr-preview/pr-507/src/data/blockTypes.js\":\"cc69ad90f5947919\",\"/knowledge-medium/pr-preview/pr-507/src/data/childrenView.js\":\"69129d1161d4dfe6\",\"/knowledge-medium/pr-preview/pr-507/src/data/clientContext.js\":\"fcb2ea0b1ae582ac\",\"/knowledge-medium/pr-preview/pr-507/src/data/dbFileSiblings.js\":\"c96fe4170ea9f85a\",\"/knowledge-medium/pr-preview/pr-507/src/data/definitionSeeds.js\":\"47af89fc2fdd4925\",\"/knowledge-medium/pr-preview/pr-507/src/data/derivedIds.js\":\"bc06e3153bb0cf0c\",\"/knowledge-medium/pr-preview/pr-507/src/data/drawnSubtree.js\":\"6d19bce3f91b8d13\",\"/knowledge-medium/pr-preview/pr-507/src/data/facetBridge.js\":\"9e46b1f9f1f8cc64\",\"/knowledge-medium/pr-preview/pr-507/src/data/facets.js\":\"5f0d293671ed1c83\",\"/knowledge-medium/pr-preview/pr-507/src/data/globalState.js\":\"5f876689365cf5af\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/aliasClaimRederiveProcessor.js\":\"3ec11f2c4d75d277\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/ancestorBatch.js\":\"56a0fcba215837ce\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/blockTypeTypeifyProcessor.js\":\"82069e5adf3f85de\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/clientSchema.js\":\"faaf827b0e39f263\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/commitPipeline.js\":\"2eba3ebbcd8dbb45\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/devAssertions.js\":\"e3477a31e6c5c573\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/firstSync.js\":\"9155fd8432eaa630\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/freshInitialLoad.js\":\"70c4740b264e63e1\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/graphBackfillClaim.js\":\"da84ec987b9383a8\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/handleStore.js\":\"ae148ff9665f887f\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/idleMarkerJobs.js\":\"8585c1fbdbae59c2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initialDownload.js\":\"a3d0ab9e0928e78a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/initializeClientDatabase.js\":\"949e35b871a569ba\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/jsonCanonical.js\":\"c4622ba0d77641eb\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelInvalidation.js\":\"48e173aa97771070\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelProcessors.js\":\"f51aae1afa912e00\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/kernelQueries.js\":\"9b3bed27d1498932\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/mergeTypeMembershipProcessor.js\":\"8b3bb039b557e4f5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/normalizeReferencesProcessor.js\":\"e0594c9141fea0f8\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/paneInteractionInvalidation.js\":\"6ae03b7354c09fd1\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/poolInstrumentation.js\":\"43a88d68e25aacff\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/processorRunner.js\":\"3c35ea32fd7e18da\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyCellBackfill.js\":\"951f10833f748a27\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildMint.js\":\"4c3646482b7d889e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyChildrenProcessor.js\":\"dda5b98bd8cb0751\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionChangeProcessor.js\":\"22b775894744a015\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyDefinitionSynthesis.js\":\"aab11731561c6240\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyEditRefusal.js\":\"d20ef7d773ae8fc5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyKeyScan.js\":\"348fe04673283170\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertySchemaResolution.js\":\"229e9c1f024b40fe\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/propertyValueEdits.js\":\"a9d706f45129f5b9\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/raiseProtocol.js\":\"c793bee56fb11ddd\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readBatch.js\":\"d088c42c5ddb7311\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/readerCatchUp.js\":\"1c845f90a3690004\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/refProjection.js\":\"bda16f7ecf7cc0c2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetLookups.js\":\"d91c9b713b78f856\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/referenceTargetProcessor.js\":\"6d18d82018c4a7a7\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/replayMerge.js\":\"0de9ca68a410a070\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/sqlBinds.js\":\"273dedc6a8b83285\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"d463e4379e400fa2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/arrivalProcessors.js\":\"c7f1db80d24277ef\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/invalidate.js\":\"db47391ca639e1b2\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/materialize.js\":\"a04570a8449e50a6\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/observer.js\":\"c2037f28a3408fce\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/syncObserver/reconcile.js\":\"bdfabe5db0df2e8a\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/timingMetrics.js\":\"8f6221eed5e05015\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/treeQueries.js\":\"653a38319ef97f69\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txEngine.js\":\"0eb6fc46cb3b9c08\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/txSnapshots.js\":\"39e40491c382d21e\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/typedBlockQuery.js\":\"25f309448a97fbe5\",\"/knowledge-medium/pr-preview/pr-507/src/data/internals/undoManager.js\":\"9a192334bcbd9b36\",\"/knowledge-medium/pr-preview/pr-507/src/data/invalidation.js\":\"1f72a4cc90afafa6\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelDataExtension.js\":\"590a87eed69ba436\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelPage.js\":\"633144fdaac0dad8\",\"/knowledge-medium/pr-preview/pr-507/src/data/kernelValuePresetCores.js\":\"4116e3457c308ab8\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbCorruptionSignal.js\":\"cc117fde884735ca\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbStorage.js\":\"eed64eb8aec732a4\",\"/knowledge-medium/pr-preview/pr-507/src/data/localDbVfs.js\":\"62a53bb5844c3593\",\"/knowledge-medium/pr-preview/pr-507/src/data/localSchema.js\":\"1d5f4ff93bd709c1\",\"/knowledge-medium/pr-preview/pr-507/src/data/maintenance.js\":\"f6b7824c11d95ecb\",\"/knowledge-medium/pr-preview/pr-507/src/data/mergeProperties.js\":\"91fedf4008eebc4f\",\"/knowledge-medium/pr-preview/pr-507/src/data/metricsConsoleHook.js\":\"cf99a2e260b4f0b5\",\"/knowledge-medium/pr-preview/pr-507/src/data/migrationsPage.js\":\"fe1c0f30cdeb2b61\",\"/knowledge-medium/pr-preview/pr-507/src/data/mutators.js\":\"372a0a5b302977a8\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKey.js\":\"f748dff8a382f9a1\",\"/knowledge-medium/pr-preview/pr-507/src/data/orderKeyPlacement.js\":\"219ce608256dd388\",\"/knowledge-medium/pr-preview/pr-507/src/data/outlineSurface.js\":\"836e58a0264d37ba\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingEditorContent.js\":\"ba22e632eef27ccc\",\"/knowledge-medium/pr-preview/pr-507/src/data/pendingUploadsSql.js\":\"378b6f2608598332\",\"/knowledge-medium/pr-preview/pr-507/src/data/pluginStateExtensions.js\":\"09db5d72eaad1a08\",\"/knowledge-medium/pr-preview/pr-507/src/data/powerSyncLogger.js\":\"25eea641a1546420\",\"/knowledge-medium/pr-preview/pr-507/src/data/projectorRuntime.js\":\"03fdc346d51524fd\",\"/knowledge-medium/pr-preview/pr-507/src/data/properties.js\":\"ec4eff09995b84f5\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertiesPage.js\":\"f7b0b517b3387c53\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyChildren.js\":\"de47306342fca982\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionFanout.js\":\"d305feabb7d2eb67\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionMetadata.js\":\"de70c72c86b89412\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDefinitionRegistry.js\":\"b2267f920c079f8d\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyDisplayMode.js\":\"7a0f1ae049d2651f\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertyRowCreation.js\":\"6fd39294150cbd46\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySchemaCreation.js\":\"7469c28720e254f9\",\"/knowledge-medium/pr-preview/pr-507/src/data/propertySeeds.js\":\"330deb83a3cafd0d\",\"/knowledge-medium/pr-preview/pr-507/src/data/recentsPage.js\":\"211c2933ac90c843\",\"/knowledge-medium/pr-preview/pr-507/src/data/refTargetComparableProperty.js\":\"149454e30385ea0b\",\"/knowledge-medium/pr-preview/pr-507/src/data/referenceBlock.js\":\"62b3a181a1a50cc5\",\"/knowledge-medium/pr-preview/pr-507/src/data/rejectedUploads.js\":\"df5809ad499498bb\",\"/knowledge-medium/pr-preview/pr-507/src/data/releasePowerSyncConnection.js\":\"15a75e636286ed09\",\"/knowledge-medium/pr-preview/pr-507/src/data/repo.js\":\"0552c00158b2162d\",\"/knowledge-medium/pr-preview/pr-507/src/data/repoProvider.js\":\"aebe447100be1552\",\"/knowledge-medium/pr-preview/pr-507/src/data/rowProperty.js\":\"385cdb9139169c46\",\"/knowledge-medium/pr-preview/pr-507/src/data/searchFilter.js\":\"8beecbfc83e1f150\",\"/knowledge-medium/pr-preview/pr-507/src/data/seedIdentityLedger.js\":\"f05a772322700b9e\",\"/knowledge-medium/pr-preview/pr-507/src/data/stateBlocks.js\":\"ff96a136a7f3e7a9\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralEditPolicy.js\":\"674e5968cfe53bc9\",\"/knowledge-medium/pr-preview/pr-507/src/data/structuralInsert.js\":\"6158f5d3df4cceeb\",\"/knowledge-medium/pr-preview/pr-507/src/data/subtreeDelete.js\":\"c205b8c88789ada4\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncStreamLock.js\":\"be3dc7649d0ba8a2\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableSqlRecognizer.js\":\"a15a5d69e40953da\",\"/knowledge-medium/pr-preview/pr-507/src/data/syncedTableWriteGuard.js\":\"bee272d9738b7db6\",\"/knowledge-medium/pr-preview/pr-507/src/data/targets.js\":\"f4dbfb5ef07a5274\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeColors.js\":\"a0cddc42edc555c2\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionMetadata.js\":\"af170549b1046c2d\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeDefinitionRegistry.js\":\"54b1437f150100d7\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeExtraction.js\":\"9e251117f938d884\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeInitialValues.js\":\"b3648e25c55ebe47\",\"/knowledge-medium/pr-preview/pr-507/src/data/typePropertyGroups.js\":\"63201bcc38113d57\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeSeeds.js\":\"345e6ea83db6ccc2\",\"/knowledge-medium/pr-preview/pr-507/src/data/typeTagger.js\":\"af01d62b7ead25a3\",\"/knowledge-medium/pr-preview/pr-507/src/data/typedRecords.js\":\"185d3abd69be7a5e\",\"/knowledge-medium/pr-preview/pr-507/src/data/typesPage.js\":\"65ee8ed01faf5d6d\",\"/knowledge-medium/pr-preview/pr-507/src/data/userPrefs.js\":\"f6fa74ec56f88fd1\",\"/knowledge-medium/pr-preview/pr-507/src/data/userSchemasService.js\":\"0bc86088448d76b4\",\"/knowledge-medium/pr-preview/pr-507/src/data/userTypesService.js\":\"d4cb1b1804435153\",\"/knowledge-medium/pr-preview/pr-507/src/data/valuePresetRegistry.js\":\"217d62fae755ba3c\",\"/knowledge-medium/pr-preview/pr-507/src/data/visibleChildren.js\":\"ca5be8004afcc5ae\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceConversion.js\":\"367ae88c56ca3494\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceFirstSync.js\":\"45bd801bc14aa37b\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceIdNamespace.js\":\"7faabdfcd132e1b5\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaceSchema.js\":\"05bfc3e47833a361\",\"/knowledge-medium/pr-preview/pr-507/src/data/workspaces.js\":\"047b14bd3cdab0c3\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadLog.js\":\"53e2c064065a38bd\",\"/knowledge-medium/pr-preview/pr-507/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-507/src/editor/BlockPasteShellDecorator.js\":\"c57cc2371fa3afd4\",\"/knowledge-medium/pr-preview/pr-507/src/editor/atTrigger.js\":\"8bdaa52f765e1a76\",\"/knowledge-medium/pr-preview/pr-507/src/editor/autocomplete.js\":\"4365cedca853acb6\",\"/knowledge-medium/pr-preview/pr-507/src/editor/codeMirrorExtensions.js\":\"1562d0cae60d3bbf\",\"/knowledge-medium/pr-preview/pr-507/src/editor/contentFlush.js\":\"cd4fa4f8a34716d2\",\"/knowledge-medium/pr-preview/pr-507/src/editor/defaultInteractions.js\":\"3ef93784b5636ee4\",\"/knowledge-medium/pr-preview/pr-507/src/editor/editSettleSignal.js\":\"9647f1e7ed97651c\",\"/knowledge-medium/pr-preview/pr-507/src/editor/insertImage.js\":\"bb8d4429d3bb5f84\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceCompletionRange.js\":\"a760ea0adafaea08\",\"/knowledge-medium/pr-preview/pr-507/src/editor/referenceTargetTypes.js\":\"3e49cafa13022e35\",\"/knowledge-medium/pr-preview/pr-507/src/editor/syntaxContext.js\":\"6a0a64678076d4fc\",\"/knowledge-medium/pr-preview/pr-507/src/editor/triggerMatch.js\":\"e17cff4527051158\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/AppRuntimeProvider.js\":\"ad9c214ea5fd18e3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/BlockFocusShellDecorator.js\":\"7760f68a18c5485d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/ExtensionRenderBoundary.js\":\"fc6a4d661a53f9a8\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/PanelContentRecovery.js\":\"3b4a3bde4aa272b8\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/apiCatalog.js\":\"486b29d21ffd556f\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/appRuntimeController.js\":\"34d8e8a1eff040ac\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/approveExtensionHere.js\":\"66d72f666ef01527\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/armedCutAppMount.js\":\"aa556138897ebe50\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/batchableKeyedStore.js\":\"eced65a4b2267b63\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockInteraction.js\":\"d21293b72049fd77\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/blockSelectionAction.js\":\"5da0d1699b07b9f2\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/buildApprovalRecord.js\":\"16595ed25ea993c0\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compileExtensionModule.js\":\"0df5fc43969c2b64\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/compiledModuleCache.js\":\"e6b4cc59f881120c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/confirmExtensionApproval.js\":\"77cc81dbe98b5dca\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/continuousGestures.js\":\"66fa6587418807c0\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/core.js\":\"2c03ef5827bd9069\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/defaultRenderers.js\":\"4bbaab420ff7c954\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/definitionFanoutAppMount.js\":\"787ebd5161a04dc6\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dialogAppMount.js\":\"db34c417cb9d2871\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensionSeeds.js\":\"79316329e529d18d\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/dynamicExtensions.js\":\"54b27cd1ca1cef7a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/exampleExtensions.js\":\"59d2495ce1aa8730\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionApprovalStatus.js\":\"50678628d9e2624c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionImportPolicy.js\":\"4569dfe99685e50c\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrorToast.js\":\"5ec42d2f40c2a0ff\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLoadErrors.js\":\"0b6b6bd63c3b7869\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionLookup.js\":\"6f437c4fe274b351\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionToggles.js\":\"71802eb9aa040b09\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionUtilitiesCss.js\":\"b5efb36e8345176e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/extensionsUnderReview.js\":\"bded91876cf240d9\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/kernelPageDeletionGuard.js\":\"4d6cda996a4d28b4\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/liveRuntime.js\":\"ed216d3e370a05b6\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/normalizeExtensionSource.js\":\"c4593b535e8e4d36\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/openExtensionsSettings.js\":\"69c3fd655affaf40\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/overridesCache.js\":\"8397749eec9e1483\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/pluginIds.js\":\"853bc2ba9c67eba5\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/processorRejectionToast.js\":\"b26ac2fff733e893\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeActions.js\":\"c07f8dc6430fe76e\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/runtimeContext.js\":\"c1d366a49809e6a3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticAppExtensions.js\":\"47d646236ee427a3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/staticDataExtensions.js\":\"e1ac4df6550313a5\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/toastAppMount.js\":\"1867c416b067937a\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/transpileExtension.js\":\"321ffa9c4dfb00f3\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useOverrides.js\":\"06db40caf1fd6e10\",\"/knowledge-medium/pr-preview/pr-507/src/extensions/useShortcutSurfaceActivations.js\":\"2e60e1c44f13a1ce\",\"/knowledge-medium/pr-preview/pr-507/src/facets/discoverToggleTree.js\":\"dfdf00203127274f\",\"/knowledge-medium/pr-preview/pr-507/src/facets/facet.js\":\"9ddec4af354d090e\",\"/knowledge-medium/pr-preview/pr-507/src/facets/resolveAppRuntime.js\":\"848190a147805a69\",\"/knowledge-medium/pr-preview/pr-507/src/facets/runtimeEvents.js\":\"a0f0004920fe85e4\",\"/knowledge-medium/pr-preview/pr-507/src/facets/togglable.js\":\"ddf655e47fd16f96\",\"/knowledge-medium/pr-preview/pr-507/src/facets/variantFacet.js\":\"89dc6d889d1371f8\",\"/knowledge-medium/pr-preview/pr-507/src/facets/verbFacet.js\":\"4dde52644c1baf1f\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/block.js\":\"6de5d7ffac918d5c\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/focusedChild.js\":\"1cae104fdd1943bf\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/propertySchemas.js\":\"c5ec23c8b07dce9f\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/typeRegistry.js\":\"102ece57b704a9b9\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAncestorCrumbs.js\":\"e2d344a1f4e4d438\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useAutocompleteListbox.js\":\"bb2c999d274fd00d\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedSearch.js\":\"a6e40a65a876098f\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useDebouncedValue.js\":\"63de745c9ae045d1\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useFacetValue.js\":\"38673a9ad1eafe58\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsFocalRender.js\":\"f91172741f627a8a\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useIsReadOnly.js\":\"44465da4a5ed0173\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMaterializeBacklog.js\":\"50de6f20f35279e9\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useMinuteClock.js\":\"f8b98deccc28e479\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePanelLayoutProjection.js\":\"ae8daec84953a69c\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/usePendingInvitations.js\":\"c1c637097a04ad16\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRendererRegistry.js\":\"a33fb8fa84ecc8cb\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useRetainedFieldRows.js\":\"fbbb6a0cc7e51c40\",\"/knowledge-medium/pr-preview/pr-507/src/hooks/useWorkspaces.js\":\"b2f0d17254308d80\",\"/knowledge-medium/pr-preview/pr-507/src/lib/utils.js\":\"9fbb3ca9fe29a785\",\"/knowledge-medium/pr-preview/pr-507/src/main.js\":\"d01ce0c9b45c4e32\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/MarkdownImage.js\":\"af4362f03157554f\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/blockSeparators.js\":\"17b07653d0a89419\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/context.js\":\"7672be115623e082\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/defaultMarkdownExtension.js\":\"f67dcea1cbf85ead\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/extensions.js\":\"2f9fd8770e6a59f9\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/renderMarkdownHtml.js\":\"993826a67d866a71\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceLines.js\":\"f302681ca085c85f\",\"/knowledge-medium/pr-preview/pr-507/src/markdown/sourceSpan.js\":\"8292d6a5cb597100\",\"/knowledge-medium/pr-preview/pr-507/src/minimal-editor.js\":\"7641f29769514dcf\",\"/knowledge-medium/pr-preview/pr-507/src/paste/armedCut.js\":\"11b0dcdabd9f7b2c\",\"/knowledge-medium/pr-preview/pr-507/src/paste/captureMediaVerb.js\":\"7ac4e2b3ab522f5a\",\"/knowledge-medium/pr-preview/pr-507/src/paste/clipboard.js\":\"1e4c9c7b410cbd24\",\"/knowledge-medium/pr-preview/pr-507/src/paste/decision.js\":\"83f5692306258329\",\"/knowledge-medium/pr-preview/pr-507/src/paste/operations.js\":\"8469ee5f3b7f485c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/AccountHeaderItem.js\":\"42c352857460e4d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/account-header/index.js\":\"7e65ee75b27b470a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a0bcf50ca38a044e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askAgent.js\":\"1c97cabbe8e50b7a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/askedStore.js\":\"5badae2afb883b23\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"0fb7934e46284e9c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/chipState.js\":\"33f6b5313d245f33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/dataExtension.js\":\"b19f39f95b2c31af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/index.js\":\"318825b6d5399007\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"3f7bd905dc6db5ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/retryAgent.js\":\"72e0f41cd08a69a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-dispatch-companion/schema.js\":\"62e8918a04ea115f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/AgentTokensDialog.js\":\"684b6cb9096ce191\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b5756260d951b2af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/addMedia.js\":\"a480e93e8cd40299\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/backlinks.js\":\"aa6a56a1db062d5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/block.js\":\"1f8e5e7dd6558eb3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/context.js\":\"dd6392f01fe4854c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/displayIds.js\":\"d2c66c5b23edcaba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/index.js\":\"e7f745ddbdbd9cb4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/outline.js\":\"3d4a4a651a9a375c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/properties.js\":\"154de2aa5b2881ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/refs.js\":\"de407781ff435160\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"706fca46b8a2805e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/search.js\":\"c8e79c33be4ea94d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/shared.js\":\"88585f6fe2c5e944\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"229a53d4c4b157a8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentViews/text.js\":\"909e5d60b223f18f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/agentWrites.js\":\"1864d1702867c64f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/authoringCatalog.js\":\"4a3b911f656602fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/blockRefTargets.js\":\"2daa8cb08abb2c35\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridge.js\":\"1c72a2dd19f493f2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/bridgeLoop.js\":\"d79960c38533df0b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/changeHistory.js\":\"48c563d793ad0608\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commands.js\":\"bcced2e4c57f7961\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/commentsCommands.js\":\"6965580ae32490cb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataExtension.js\":\"1e9b74b92af803b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dataModelGuide.js\":\"3784512251488326\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ab7324d3791ba68b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/describeRuntime.js\":\"873e08ba47e7e8e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/extensionLint.js\":\"4b28c24504cc0074\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/grainAudit.js\":\"70883d7c8310a448\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/healthCommand.js\":\"1aaf35615eea4b9d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/index.js\":\"63e1851b9f14d03a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/presetIdentity.js\":\"a0ce2623e11b8e16\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"24a45dd1238f8ad4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/readMedia.js\":\"19282ca4f1fc5b64\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/schema.js\":\"8d7d5c13e753155d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/serialization.js\":\"d989c6cac98e05df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/targets.js\":\"684df6e2b55e64fd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/tokens.js\":\"b3b61e459ba25d5a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/watchEvents.js\":\"4aa8f3eba24d4228\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/workspaceGuard.js\":\"6b8f149a4c3c99ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/agent-runtime/writeCommands.js\":\"a7a82cb05f08fd47\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/AliasCollisionToast.js\":\"cf9ce2bccb353b3c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/DuplicateNameBanner.js\":\"c80e9d2397b8e187\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/collisionMerge.js\":\"6d8a0b335ab48269\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/dataExtension.js\":\"7ae9c8945a4107c1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/index.js\":\"4c541a86bde446c6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/mergeCollisionAction.js\":\"1654359a21bc19e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/pageStyling.js\":\"a6bf179eed0939b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/rejectionToast.js\":\"636d2d05a4b7763c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/alias/syncProcessor.js\":\"f3b9ad3450721d33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/actions.js\":\"81191ae7f82e284e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/addComment.js\":\"98902ca2f559aa17\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchor.js\":\"36a23060e2151ad9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/anchorState.js\":\"fc3a228b50d70a48\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentCard.js\":\"f8fa6150905a5011\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentLinks.js\":\"63223419614cb910\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentMoveActions.js\":\"a7018aaa3dfc5187\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/commentTargetPicker.js\":\"4d6c7c5e0b46eb29\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/confirmThreadDeletion.js\":\"a3ca373644dcfe4c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/container.js\":\"1e51983a4059d28f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/dataExtension.js\":\"11069a8f58b8a1a4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/deleteComment.js\":\"8504501d6da62dd9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/highlights.js\":\"96b71dbaebdcd357\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/index.js\":\"4633a0a991eab34c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/linkedCommentsPill.js\":\"f0665f779cc7a686\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/margin.js\":\"c5721bde39d87c02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginAnchorLinks.js\":\"254da342b805c7e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/marginSchema.js\":\"80148866dd8ded88\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/newComment.js\":\"cc408ada3f22245e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/placement.js\":\"84a1b933b7e24638\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/queries.js\":\"146cbd8431b41eaa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotePosition.js\":\"4191908a62f50792\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedIn.js\":\"bd261d970832adc8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/quotedRange.js\":\"d74a162700193d4d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/rangeRefs.js\":\"80ffcbf30094deeb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readHighlights.js\":\"12e84d245ce183f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelection.js\":\"7c334b319ca0b40e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/readSelectionUi.js\":\"ca4e388b0b330279\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/reanchor.js\":\"f974fbab30ee03d4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/schema.js\":\"f5b3951b6b77bc71\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scope.js\":\"5ba6fabed58f796f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/scopeThreads.js\":\"aec1a3021974c74c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/splitRetarget.js\":\"40db4626fa71db50\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestionCard.js\":\"6daa3791b0ff1ae4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/suggestions.js\":\"d21881d7bde2fada\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaries.js\":\"d86b600b9f44e789\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/summaryBatch.js\":\"3e7ff82b10469984\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/surface.js\":\"e32a12c588cbb20d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threadNavigation.js\":\"1d9ebf6552b8a81f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/threads.js\":\"ac8cbe6547a55c2c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/ui.js\":\"6711bc29e9c6704e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/annotations/uiStore.js\":\"b5c025fcce024022\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/appIntents.js\":\"571acab005a4467f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/confirmSharedContent.js\":\"68e258d9a0733d43\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-intents/index.js\":\"c20d5cf6a899a153\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/index.js\":\"7926c244df0cbf47\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/app-update-prompt/status.js\":\"01d3039eff3092fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"24a7db172b3635d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaBlockRenderer.js\":\"544c673e4b123ec9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaDownLaneReplicator.js\":\"ac3ee51a1c9569b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/MediaUploadReconciler.js\":\"c705372741b442e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetDownLane.js\":\"93f7e5b864a84893\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetResolver.js\":\"62e999b32e9113e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/assetUpload.js\":\"c36efd8d2aad9735\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/attachmentCleanerIO.js\":\"662729ea0063b997\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c137453722d22208\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/blobStore.js\":\"805c0474b1ccbbe2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/browserMedia.js\":\"713d301cf12df061\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/byteStore.js\":\"23bccac78209590e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanerIO.js\":\"cb176d53104fd766\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/cleanupAttachments.js\":\"edab924043eb1ac1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/dataExtension.js\":\"57cb5569cbd7a1b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/downLane.js\":\"7f8ed1edffca85b2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/index.js\":\"a5abe60ffa39532d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/insertImageContribution.js\":\"b72d8ecff335af7b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneArming.js\":\"3ff65d9a14b14b26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/laneLock.js\":\"6588bc2ff4e1e7c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaBlock.js\":\"854f387afc16d773\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaCapture.js\":\"42d30bc68f1d200c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaLanes.js\":\"275f659e4e699c78\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewers.js\":\"8d545d09f5fcf6c5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/mediaViewersFacet.js\":\"326fcd5453f87fb3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/pasteCapture.js\":\"1bb448eef8fea520\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/resolver.js\":\"2cd8781bf6d9599c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/retryUploadsAction.js\":\"a264c90d32ebbff3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/storagePaths.js\":\"73615e494554de98\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadDrain.js\":\"1efe063fefad6e07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadLaneStatus.js\":\"971a1e29ddc0a7d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadReconcile.js\":\"20d4a6e11f056382\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadRecovery.js\":\"91dc3c3b7a0a8032\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/uploadStore.js\":\"0da86225aac302e5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/attachments/useAssetObjectUrl.js\":\"55781c6f52a37543\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"8a7fa148e2c4964d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/BacklinksViewSection.js\":\"8cc278803f20122a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/facet.js\":\"a264a4e7452b8efc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/index.js\":\"f13cbffac7adca05\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks-view/prop.js\":\"6ec46b9d0b93f09f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinkFilters.js\":\"40098c8431d664cb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"0c428b7242bdaf03\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/BlockEntry.js\":\"e18ddb9585a9f646\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/LinkedReferences.js\":\"43ea0e3f92a88213\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"e83e78ca6b41308f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dailyNoteDefaults.js\":\"bfd7bf4e849d2759\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/dataExtension.js\":\"6b8953f46ed26dbd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/edgeExclusions.js\":\"3f1dae73d949ced4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/filterProperty.js\":\"f05b59cb3dcd644a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/index.js\":\"7f48081adba12c8c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"82f093b4310a0111\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/applies.js\":\"0843bd67ac7be139\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/countQuery.js\":\"d66d364eeb9dbb5c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/expansionStore.js\":\"a44d0b280cfcb714\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/index.js\":\"81295d44a63bc25b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"e4c195f485bb3895\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/presentationInvalidation.js\":\"29ca683abc6687c8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyEditorOverride.js\":\"cf505ea543c0e080\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/propertyFilter.js\":\"2f3422ea32553851\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/query.js\":\"2fd01308fd70246a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/resolveFilter.js\":\"27322a651b94f2d8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sourceBatch.js\":\"995d48ec96c069c2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/sources.js\":\"1825223cab11d225\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useBacklinks.js\":\"c54f09bb9a938c0d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"990ee43a3f07776a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayCelebration.js\":\"29cda41580626560\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/BirthdayOverlay.js\":\"ebc35fd0b087ff95\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/gate.js\":\"2dfac4cd8be3042c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/index.js\":\"04ef7f5e2ea66b6f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/birthday/wolfTheme.js\":\"84772b5ad8e19090\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/BlockDragLayer.js\":\"059ace09347c68f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dragController.js\":\"9ef653f0a8c3b7be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/dropTarget.js\":\"9830e79e8690f765\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/index.js\":\"043e8e75f53212c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-drag/projection.js\":\"bce5b806c719c005\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/BlockMetaCard.js\":\"13f6ddf322ac06fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-info/index.js\":\"04c216664505750d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/AddTagDialog.js\":\"050723ee5db70b26\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"7ddbc0ce776ad0d5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/TagNameIssueHint.js\":\"e86d8085a3c24222\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/addTagAction.js\":\"ed24b2cc1ad00ff6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/appendTag.js\":\"53fafa372395c482\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/config.js\":\"b22bc15889c8ea86\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/dataExtension.js\":\"e295c125a8904cfa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/index.js\":\"4ebb8ebb0198a8de\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/block-tagging/propertyEditorOverride.js\":\"22e0324b74efa3f8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbList.js\":\"86d0053035457e0e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"6505a4ee6120e867\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/Breadcrumbs.js\":\"57006569adfba4fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2f058a3f0bd9416b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"4018c93f4e386690\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/index.js\":\"d1e32e1c17a00b9e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"b9784a01ff7c25ff\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/CharacterCountItem.js\":\"fb4abc796faf71a8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/ProfilePropertyEditor.js\":\"57015c40c8cea359\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/actions.js\":\"20547a27b658ecf7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/blockType.js\":\"bfa0593d0ac07764\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/charCount.js\":\"5cc6d7d0fe35d927\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/dataExtension.js\":\"dcf9be75900e8172\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/index.js\":\"e9c391a3ff5ac60a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/profiles.js\":\"afa415d3cf7b263f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/properties.js\":\"e46ec0f62b48c744\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/subtree.js\":\"1dc165db83ddbf30\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/character-counter/textCounts.js\":\"0a6ae512b55954a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/colemak-keybindings/index.js\":\"fab02af70f71c9df\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/CommandPalette.js\":\"bbc4023a86117ac2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/HeaderItem.js\":\"0e6cb0d1be5df99f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/context.js\":\"567c244c8f9aeebf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/index.js\":\"b685234435f8ee1f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/selection.js\":\"6b1f861fee8fbafb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/toggleStore.js\":\"5524b6d80782701a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/command-palette/useCommandPaletteActions.js\":\"5d78da1d8431aa6f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ContributorBadges.js\":\"074bb912bffd85bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/ProfilePicture.js\":\"aefaa8a85a40881f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/author.js\":\"64a79afb0b02416a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/codeMirrorExtensions.js\":\"2dd0fc07085a8e89\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/dataExtension.js\":\"9847003f3c6eb5c9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/index.js\":\"8dbdb7660fdaa4cf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/mentionAutocomplete.js\":\"bdadda803b42e0c1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/processor.js\":\"4ae84a06fb272e87\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/profiles.js\":\"1ae6fd9ca65c6b98\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/queries.js\":\"b61e02be5d0d10bb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/schema.js\":\"f808dbc19e3715b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/contributors/useCommentAuthor.js\":\"c91aebce0101e617\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"27889141d9a48df8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/followOrigin.js\":\"30db038a19cb0092\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/index.js\":\"77189b11068ba246\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"7b9a09affe6ef683\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"4cda6f5371e72819\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/CalendarGrid.js\":\"f1fe98cea4dd46c6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DailyNotePicker.js\":\"784e96c7a40ee9e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"dcf4cf6afa59b935\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateNavDecorator.js\":\"4ebf52ecbfaa84d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DateScrubOverlay.js\":\"0fb2f38d554bcd72\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayPropertyControl.js\":\"721be8ff3d36a20e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/DayValueReferenceControl.js\":\"1c163053bde429a0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/HeaderItem.js\":\"a8bf79b20ac5a7d0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/ReschedulePicker.js\":\"6e179a131a7de429\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/SpreadDatesDialog.js\":\"1f11222f0a536111\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/actions.js\":\"23000fdfc8f18369\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/blockDateAdapter.js\":\"ab20356a694ddb5b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/calendar.js\":\"3b98ebf52b8e0b42\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dailyNotes.js\":\"77dd1872210e268a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dataExtension.js\":\"0c8b49ca7840f650\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubActions.js\":\"6168f82557a2d5e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGesture.js\":\"ad988cb2eef24b1e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubGestureActions.js\":\"bac20876307b12e8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a47501df417a464a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayProperty.js\":\"caeffe8275d28dac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3736e5486ccbcac2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/deletionGuard.js\":\"015bb7a68de7361a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/dueQuery.js\":\"80ee4c5509ca9cd8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/index.js\":\"7a09bec66cbdd81b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/landing.js\":\"256fd93592aa765f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/localSchema.js\":\"cfdd87761ec91f85\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/referenceDateAdapter.js\":\"5aae4204b3316dd1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/rescheduleAction.js\":\"6e4ba6a9ae502896\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/schema.js\":\"44837dc40bb56e7a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadBlockDates.js\":\"64dff5b8e828bc0f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/spreadDatesAction.js\":\"474bd56de297c1d2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/today.js\":\"a2b6417cd142efdf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"104176df5d16fb1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"c3b45ccefd5ac9f2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/audit.js\":\"fcb6ab1566ea638e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditAction.js\":\"dc9b319b2e539dd2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/auditRanges.js\":\"508cb31e7054fafe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/diagnosticsSource.js\":\"e06544f445e4b726\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/divergenceScan.js\":\"a0f750366124867d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/index.js\":\"d3fc67619abd4c07\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/propertyChildrenChecks.js\":\"bae7632b16da30d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/referencesMirror.js\":\"a07bde64b8bedba4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/rowJson.js\":\"152a0c2382021dad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/schedule.js\":\"2e43414cf79be6b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/data-integrity/store.js\":\"d64d3a39345058f4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/action.js\":\"0cbe292e85751bcd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/index.js\":\"e10512a21d428e8d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-maintenance/plugin.js\":\"293ec1f9e95d4d61\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b768bee540d1061c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/actions.js\":\"d47aa3e7e165c4d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/changeMarker.js\":\"aa26615f806aed06\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/diagnostics.js\":\"4c033f165ef2890c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/fileSystemAccess.js\":\"acb93d358388bc12\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/filenames.js\":\"9c4e3177e901f826\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/index.js\":\"94c5c0e4b79e2371\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/mirror.js\":\"b1d545d3497a5800\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runLock.js\":\"ac0f5aa094c49746\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/runtimeHealth.js\":\"6eaf19a3b4707c67\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/schedule.js\":\"f2c8b17f9a39760f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/db-mirror/store.js\":\"c28187b28e25558e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/index.js\":\"feee9f3164eb16ad\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/default-themes/themes.js\":\"ac44024b522acecb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/facet.js\":\"05f80fb0dd4cfff4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/diagnostics/useDiagnostics.js\":\"d9a1a27a172ae4f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/dismissals.js\":\"4476a32cad0b97cd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/index.js\":\"63eee8ba6bfe0bbf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/status.js\":\"38a536b77d9c74bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extension-prompts/store.js\":\"99a072caae128762\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"b3c0c4389845e955\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/ExtensionsSettings.js\":\"72bd8adc94dc3c33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/actions.js\":\"912206f7d29c9c7b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/config.js\":\"1eb5195aef47b738\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/dataExtension.js\":\"e875b5b67ef56758\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/effect.js\":\"4bf0b4c21b9168b8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/index.js\":\"9bad78563f3b11c8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/propertyEditorOverride.js\":\"9205aa25d817f823\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extensions-settings/useToggleTree.js\":\"f81fd172f03606e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/ExtractTypeDialog.js\":\"1851e89f18d7ec8d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"096e9f9d458278db\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/PropertyShapePicker.js\":\"703cc8b0ae4cd93d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/action.js\":\"9efe3d02b929576d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/extract-type/index.js\":\"51d520bf9a201549\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/FindReplaceDialog.js\":\"a2270e2aa14cb4e0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/HeaderItem.js\":\"c0f6fb14596a384c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/dataExtension.js\":\"e7b219dc8230f34b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/index.js\":\"a38fe771d13e5cdc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/search.js\":\"541d2f32490ed261\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/toggleStore.js\":\"9c77051d6f7d52d1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/LocationPropertyEditor.js\":\"0edb0223144fc8f4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/MapView.js\":\"b5b7848d190787e7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/blockTypes.js\":\"61653f4778ff894c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/codeMirrorExtensions.js\":\"39638b7899805100\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/createOrFindPlace.js\":\"034159db1974f6a1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/currentLocation.js\":\"1e49f839156d68ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/dataExtension.js\":\"ee316b89353c04ab\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/geoContentDecorator.js\":\"c01e93503ea26835\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/googlePlacesClient.js\":\"1d493dbe5b1f21fe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/index.js\":\"2a49028458f1ab7e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/locationsPage.js\":\"7b79927a963ebaac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/mapViewport.js\":\"6a0bc03692ab2b6e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/pickCurrentLocation.js\":\"a2f289f20546033d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeAutocomplete.js\":\"eb2a7a4a94e48342\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/placeNameCollision.js\":\"6ab701940c1841e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/properties.js\":\"d6017651d0190d0a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/propertyEditorOverrides.js\":\"950420a8c5491bb5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/query.js\":\"ec80b6b698f94039\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/geo/usePlaceSearch.js\":\"51fab5aadad6e591\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"409616025c686c38\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"e368474030549e47\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"5c0b8909b1f1df97\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/config.js\":\"7e9c44b252bb84c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/dataExtension.js\":\"ed8c1530f213540a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/facet.js\":\"ecf09a779429ac50\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/grouping.js\":\"76bd4cf9ad4273bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/index.js\":\"7fdb0302b18c0071\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"af6bb52f5c0f603f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/query.js\":\"bb2207d9e836efb8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/resolveConfig.js\":\"77eedc31b0c0489b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"59bc2f8651be239c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"e886d5661ca307e9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlDocumentContent.js\":\"0a75e0245414fa32\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/HtmlFrame.js\":\"aa50c8589a31b93c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/actions.js\":\"2cf9030f8883cef1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/blockType.js\":\"0a658c5e3d8a82a9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/confirmRunScripts.js\":\"660dd49efc8a2a49\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/dataExtension.js\":\"91e875d28844ceb0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameAnnotations.js\":\"7f6eee4656ca6e65\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameDocument.js\":\"467e53ea2fcc1ee0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/frameTheme.js\":\"a0e583f0c13175f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/index.js\":\"bfbab6a9d310b9ae\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/scriptConsent.js\":\"8713287fb61edd45\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/sourceMap.js\":\"fcaa66e510f2627a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/html-document/useDocumentScripts.js\":\"c6863d2f11dc5d2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/index.js\":\"351d3fe7b3002703\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/record.js\":\"21be51e0431a5cfa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/recordStore.js\":\"7eff5fbbd1c1593f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/responsiveness.js\":\"83fe7c2097c3a982\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/schedule.js\":\"e015ef260a5baaf0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/interaction-metrics/sessionContext.js\":\"880fff9a1f5ce4e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5e0ca2cfccd29581\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"cf8c1e72cec99664\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/actions.js\":\"f4de947182f8c827\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/config.js\":\"b4e348327d462c38\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/dataExtension.js\":\"352f21a31fdca967\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/effect.js\":\"e78a39226dfd5902\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/index.js\":\"1df812cbeee1232f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/keyCapture.js\":\"4e39f74079779012\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/overrideStore.js\":\"4531a28364b11a30\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"eb20e9ea0558921d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/HeaderItem.js\":\"f4baa528c1271a0c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/LeftSidebar.js\":\"1f7cce94d810d453\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/actions.js\":\"c75525a42082b149\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/facet.js\":\"15af4f2983022fb5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/index.js\":\"930465d988f32c5d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/shortcuts.js\":\"3ad1286513f9701b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/left-sidebar/toggleStore.js\":\"6f0189931ee8a08e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/MergePicker.js\":\"36c47fc38422ec1a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/index.js\":\"260cfd5d2a12fe33\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/mergeAction.js\":\"bb2843a7fc05bfb6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/merge-blocks/strategy.js\":\"e4c3535d28966500\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/Button.js\":\"b1ecbe16352c528e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8ac60a632aeffae2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/defaultItems.js\":\"02842ddd5ca706f5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/facet.js\":\"376ec3fb83f44f28\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-bottom-nav/index.js\":\"deea853a0f39c921\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"baa1148055ef1833\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/actions.js\":\"93b53840c09336bf\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"47562aa2d09d9328\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/facet.js\":\"df01da8c1580ad57\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/mobile-keyboard-toolbar/index.js\":\"a8083595131b872c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d170c717e873f5d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/blockSubtreeMembership.js\":\"baa64007f6c71a2f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/contextMenuItem.js\":\"efd3539e87fa818a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/index.js\":\"efac214200b78094\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveAction.js\":\"6956a832d10d93b6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/moveBlocks.js\":\"2b7a9e51b8ced494\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/move-blocks/selectionAfterMove.js\":\"34b013b5ee21c9b3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/TutorialBanner.js\":\"c7b41ffed383e4f3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/action.js\":\"0b0602fe375693f0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/bannerDismissal.js\":\"5596f8a8115d6e28\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/documents/cheatSheet.js\":\"2cbb7d236e733195\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/index.js\":\"8b03d078547f0015\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/keys.js\":\"5bf32eb890320061\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/landing.js\":\"c8b99baa94d00eaa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/outline.js\":\"6585df2a330b27c2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/onboarding/seed.js\":\"9fd11fd75870176e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6bcb2cd838ab887b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/analyze.js\":\"2b55de349ba59302\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/diagnosticsSource.js\":\"b6109b0199dab631\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/index.js\":\"f4a6c45bd7adcf2e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/load.js\":\"476e4a08cf6deda8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/monitorRun.js\":\"f5fb6ab3f8c461af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/schedule.js\":\"93a91c243d8dece6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/series.js\":\"aceab478d744b67b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/store.js\":\"b9db9cf942aba91b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/trendAction.js\":\"4e20faa6b9848aa1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/perf-monitor/verdict.js\":\"83551565f6f8c51c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/clickToEditAction.js\":\"fc71b14307308655\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/index.js\":\"2ae91ae562a43c43\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/plain-outliner/interactions.js\":\"69507e8cad1b3d2f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"80e4601da2e8cf46\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGate.js\":\"327f95537d57699e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/MigrationGateDialog.js\":\"adb998ecc01c6b58\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/action.js\":\"a2b3cf8afa516b1c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/index.js\":\"b334228f37d65229\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/localRunMessage.js\":\"d476d0903d68b8fc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/plugin.js\":\"2a88597de59b8f92\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/progressReport.js\":\"3a3f15b4bbebb7e2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/properties-migration/sweepProgress.js\":\"21723b54288f9a8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/FieldRowRenderer.js\":\"d45c10efcb84caef\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/ValueRowRenderer.js\":\"81f1b0f259b91ca6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/actions.js\":\"205a941372a427f3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/autocomplete.js\":\"850258868b3112bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/fieldRow.js\":\"5cc3bc8d8b55528a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/index.js\":\"7cae085ca227a896\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/referenceWarning.js\":\"1becf088ddbddf6d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueAutocomplete.js\":\"b61a0f3d03b1411b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/property-rows/valueSchema.js\":\"a2b910b5db68269f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/HeaderItem.js\":\"2692d2431b523645\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/QuickFind.js\":\"16150659bb03c172\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/index.js\":\"15019c061bf23fd1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/recents.js\":\"0d02946d265c23fd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/resultItems.js\":\"625ea963ea9c75ee\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/selection.js\":\"0ceb64f87c61b89f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/quick-find/toggleStore.js\":\"4e7ebf96daaf3478\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/HeaderItem.js\":\"c107a8135f75af8d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/RecentsPageBlockRenderer.js\":\"ea10333fc18be8c7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/grouping.js\":\"8dbc4040a6448d8f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/index.js\":\"b0735405444f3ed7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/recents/target.js\":\"269991d7fdf9d81a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/codeMirrorExtensions.js\":\"a9a46d9020d43242\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/contentPrefill.js\":\"62dd1be29291bef7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/dataExtension.js\":\"11812cb8c43244d9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/index.js\":\"c382b50f11604bc0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"79f048cf5bc208f8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/invalidation.js\":\"55807f4adca78eb5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/localSchema.js\":\"c5de29cdda67b3f7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/index.js\":\"c6588960dcdcab2d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1ac37be88f8227b3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/index.js\":\"c1a810d784e9699f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/referenceNode.js\":\"6528f915bb637c30\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/remark-reference-occurrences.js\":\"bdc92bfb2c75f3e3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f684d3ee239e9264\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/index.js\":\"643ba59fe77cbd08\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"cabfa5602fd74482\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"bf9f2d9aab6c4608\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/mergeRetargetProcessor.js\":\"282dcdc2a7903e51\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/parseFence.js\":\"1566217f248c1dc7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceParser.js\":\"90460dd2d9c1ac5f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referenceProjection.js\":\"54b5abbb38799aec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/referencesProcessor.js\":\"11f0d11b3431fe3a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/renameProcessor.js\":\"f92fa6d245890bf2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/references/spanReplacement.js\":\"2dcfaca18621d2b0\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/htmlToOutline.js\":\"430fa2bd406fa143\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/index.js\":\"cecd502b031898eb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3434174726b61f7a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/rich-paste/pasteDecision.js\":\"5166752891882b9e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/action.js\":\"3a7724ef7a77b473\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/blockIds.js\":\"ca8d291ac2d322be\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/content.js\":\"5839be2f76d58db5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/effect.js\":\"d055a5571d2c8dfd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/ids.js\":\"c1430f9bb7a43db4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/import.js\":\"e4df1d68539a0904\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/index.js\":\"6f218cd82781747f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plan.js\":\"668ec9e137cb4032\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/plugin.js\":\"4719a0abc852d613\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/promotion.js\":\"883c7b727b4cca89\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/properties.js\":\"5fec81ce1a809de7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/references.js\":\"a6eba2487c80187c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/report.js\":\"7e5ad2347a4e4e94\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/roamMemo.js\":\"36be98d2b121b874\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/runtime.js\":\"00369ccc1a0a3942\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/schemaReconciliation.js\":\"73a101d6723467d4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/srsMarkers.js\":\"777a0247700cba4d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/todo.js\":\"6edfff693b26ec9a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/typeCandidates.js\":\"698ae82fd49978e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/roam-import/types.js\":\"173b2bbd5532f3ea\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/index.js\":\"66fdda8db7cb4f9f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/search-health/store.js\":\"ceebc5b58e4dd6d6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/HeaderItem.js\":\"1f24359ebb029e4c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"23b69e032efef409\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/index.js\":\"a38bcc39fd6eca1d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/model.js\":\"7f9e01ca8900b2a5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/toggleStore.js\":\"8dd8353c397c31d6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/shortcut-help/useKeyInspector.js\":\"156c87447c393cfc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c148ef3ebac88b76\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/ShellDecorator.js\":\"149f25af41e31ef1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/actions.js\":\"62da1cdab009f098\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/exclusionsFacet.js\":\"6725f253a676a3fd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/index.js\":\"6e76c7bcf21a1849\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/shell.js\":\"bad62510f4fc4065\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/surface.js\":\"7c4b5ccb923fccf9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/spatial-navigation/walker.js\":\"a6dc938f6dcf29cd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/RescheduleToast.js\":\"6d5bbe145dba622c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/dataExtension.js\":\"57852ce2c73156ec\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/index.js\":\"1e740d206e9be9e4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/indicator.js\":\"0280b6958ad0f0a6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/moveSrsState.js\":\"ff0af41992225ec5\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"9f5e9fed64026e25\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/scheduler.js\":\"d9b1abb74b539459\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/schema.js\":\"6d3c63723704ed50\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"fc4b02650a8aa5dc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/srsClipboard.js\":\"0621012bf4e9ac84\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"12f73119176fbd40\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b6fca944fc1dc8fe\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/DeckPicker.js\":\"07ce9ea530a83137\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewControls.js\":\"ee398463a5b6826a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewDeckRenderer.js\":\"3fa1f6dd0b7ee20b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/ReviewSession.js\":\"a9250578e82b2f53\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/actions.js\":\"98c16263028def8a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/archive.js\":\"6b27610392a1f375\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dataExtension.js\":\"667f28f8fe391565\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/deck.js\":\"2602b27978025b49\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/dueQuery.js\":\"26005a3e32fc35bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/gradeDecision.js\":\"1b2598ee03fa65ed\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/index.js\":\"bbeb165b5ea17c58\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/keyHints.js\":\"9132ee6de9b2481e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewCardLayout.js\":\"2eca52185176c5de\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/reviewProgress.js\":\"3959cae4ec944c4a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/schema.js\":\"e89495d0f188aaba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/srs-review/useDueCards.js\":\"6b8d56f338c07535\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/index.js\":\"7a679b936e99bbd8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/startup-metrics/record.js\":\"2686fbca36bf28b9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/index.js\":\"0c2053a4cc4df5d3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/persistenceStatus.js\":\"d8a4fe80af2573c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/storage-persistence/requestAction.js\":\"24b9714c57c061e6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/TypeChipsDecorator.js\":\"f3ffe272359af28a\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/codeMirrorExtensions.js\":\"178e96844e32aff1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/index.js\":\"c8d6287b9cdd07d7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/supertags/typeAutocomplete.js\":\"037124023cf9c782\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"05de5fa906149cf7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/actions.js\":\"c531762b6c3904fa\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/anchor.js\":\"1be52d73b0f2ae75\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/events.js\":\"f0cca20a9adfb4f9\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/gestureActions.js\":\"6d12c9f4347c8641\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/index.js\":\"a5321b177ca0a382\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"3e76ef774470a600\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/collect.js\":\"208bbe5c7c0bdb53\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/index.js\":\"04eac068ad7eff1b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/sync-metrics/record.js\":\"9d5b9a96bbf6aa7b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/RejectionDialog.js\":\"1a772eef567b1a78\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/SystemStatusHeaderItem.js\":\"3f01e5c2ea6ad0c3\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/index.js\":\"03e1bef4bd123891\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/model.js\":\"873bcd79d3bc9134\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/queueCounts.js\":\"312588f9792fda12\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rejectedHelpers.js\":\"7aae8a1226e23b8e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/rematerializeAction.js\":\"045a1ba642d99757\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/system-status/useHysteresis.js\":\"1a7cc17533a5d668\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/ColumnHeaders.js\":\"f6b16e53f4e18bcc\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/QueryUi.js\":\"4c63cb5e59727df7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/TableLayout.js\":\"7b0de3799f683f5d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/actions.js\":\"f0c5f1d64fa1b360\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/cellEdits.js\":\"5114f0ce131a8066\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/childrenViews.js\":\"595493980cd01cb6\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/columns.js\":\"42f134e2b7127d02\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/controller.js\":\"fe2b345c1abd3d27\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/convert.js\":\"fbd22375dc004ce2\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/dataExtension.js\":\"639679159054081d\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/index.js\":\"dac7c7fe672ceaf8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/keys.js\":\"169bd729f73d9a75\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/model.js\":\"d49c2a531adb8315\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/QueryText.js\":\"14591deaaf489218\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/backfill.js\":\"500d16459a704765\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/completion.js\":\"8c0f41f19db251ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/format.js\":\"55c902987aed90b4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/parse.js\":\"f2d472e193bcb546\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/queryValue.js\":\"0ca34f2a5af1c5af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/registrations.js\":\"0c8eaa8bf1e87f6f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/query/source.js\":\"7099f6814ac36099\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/registry.js\":\"2b1692e397c531ca\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowGutter.js\":\"f67cd7389aa2ca9b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/rowVerbs.js\":\"8a00ad928ff27ad4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/schema.js\":\"ff418488b2301e31\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/tables/sort.js\":\"a9736fcdbdd6772f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/effect.js\":\"45df0b33bbd8d877\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/index.js\":\"c5c1124d00391e6b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/theme-toggle/theme.js\":\"348f2cf8f7a303fd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/actions.js\":\"28d24c91078c4dac\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/dataExtension.js\":\"9415b3b1c6105f6e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/index.js\":\"919524a0f4b32179\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/todo/schema.js\":\"0404b0450ad14fd7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/TouchSelectionLayer.js\":\"bfc892c50cd4ff17\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/actions.js\":\"5b051936cc50816b\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/defaultItems.js\":\"4436e3b196b776bd\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/facet.js\":\"0db4f1d4c8dbb3fb\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/holdRecognizer.js\":\"424d545c6edf05af\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/touch-selection/index.js\":\"20b8bb563cf8ff44\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/UpdateIndicator.js\":\"d213061735b04605\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/index.js\":\"7f847b553cfb3fe7\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/update-indicator/loadTimes.js\":\"6176bf55a922716e\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoNotesRenderer.js\":\"7f8fde766881121c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoPlayerRenderer.js\":\"1466a690f3fd44c8\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/VideoTimeStamp.js\":\"be3d3f79baf3e0ba\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/actions.js\":\"ffa4618224b32048\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/index.js\":\"f78ee4c4293f7445\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/markdown.js\":\"c8041ef49803a415\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/notes.js\":\"0e4b7f8a1f05830f\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/registry.js\":\"8870bb10198a6856\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/remark-timestamps.js\":\"28c19d8d2cebab66\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/video-player/view.js\":\"af860a057c75b481\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/LinkHints.js\":\"15ba13f4daa03cd4\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/index.js\":\"ef091d5c5eff9dd1\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/model.js\":\"ba595e45a6903206\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-link-hints/settings.js\":\"a7aaccb94460d602\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/actions.js\":\"883cfc6c64625790\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/index.js\":\"1cca14393d9a3828\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/vim-normal-mode/interactions.js\":\"179095f086a2bc7c\",\"/knowledge-medium/pr-preview/pr-507/src/plugins/workspace-header/index.js\":\"e59a3ad9f25d453c\",\"/knowledge-medium/pr-preview/pr-507/src/registerServiceWorker.js\":\"e6c4b374b5dfd69c\",\"/knowledge-medium/pr-preview/pr-507/src/requestPersistentStorage.js\":\"0adbfe1bd08223f4\",\"/knowledge-medium/pr-preview/pr-507/src/services/authRequestDeadline.js\":\"51f91befb616df83\",\"/knowledge-medium/pr-preview/pr-507/src/services/authStorage.js\":\"9fd2239f212616c0\",\"/knowledge-medium/pr-preview/pr-507/src/services/powersync.js\":\"bf3a303d365dcd75\",\"/knowledge-medium/pr-preview/pr-507/src/services/supabase.js\":\"baa0bf2bc871485c\",\"/knowledge-medium/pr-preview/pr-507/src/services/uploadErrorClassifier.js\":\"5d6b7a45a161a514\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/ActiveContexts.js\":\"2a699bc330f30b7a\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/HotkeyReconciler.js\":\"042889623af0408f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/WipeLocalDataDialog.js\":\"324972aa8ae4cf06\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionDispatch.js\":\"e4b1417d43de1e2b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionKeyHints.js\":\"45703b12ce1b1558\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/actionRefItems.js\":\"ff89e2d81591598b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/applyKeybindingOverrides.js\":\"8ea64eb7edc837df\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockActions.js\":\"230fc25331fe263f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/blockMergeGesture.js\":\"0b648519044c98c1\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/canonicalizeChord.js\":\"0d66f819595be48b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultContexts.js\":\"deb2b3a47b5c16e4\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/defaultShortcuts.js\":\"d9d42fb95f876321\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/effectiveActions.js\":\"ab51bea286d5dab1\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/formatChord.js\":\"131329c7cf9e639f\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureAction.js\":\"edfa660bf339ad89\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/gestureBinding.js\":\"70e1246fa1bf6e12\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/holdRegistry.js\":\"55cfa8f0878f5968\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingConflicts.js\":\"8f5c439fcbdc6e73\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/keybindingOverrides.js\":\"3b8c68d12a25d58e\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/pointerAction.js\":\"972742c58d87552b\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/resolve.js\":\"ee538f347f017319\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/runAction.js\":\"60ae15960969c306\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/sequenceMatcher.js\":\"6771709c1256b68d\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/types.js\":\"b11b725079598eaf\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionContext.js\":\"55459b2f210859c6\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/useActionDiscovery.js\":\"4c5b6cf371ec693d\",\"/knowledge-medium/pr-preview/pr-507/src/shortcuts/utils.js\":\"13e4544de138ff17\",\"/knowledge-medium/pr-preview/pr-507/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-507/src/sw/bootStore.js\":\"78d7037be6540027\",\"/knowledge-medium/pr-preview/pr-507/src/sw/previewDatabases.js\":\"6e60963b514d136c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/byteTransform.js\":\"af04941da498abe0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/attachmentCleaner.js\":\"0d759930e5e54e3c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/attachmentParts.js\":\"c57eb6aa981187e4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleParts.js\":\"9033187e01a45282\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/bundleRecord.js\":\"38bdf2c5f7ba841d\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/manifest.js\":\"24722dc018fd14d5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/takeBundle.js\":\"f0adc32ebfcc7732\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/bundle/verifyBundle.js\":\"9af9e9b267f41f94\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/cleaningStage.js\":\"1105a5d6137d7850\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionKey.js\":\"f5c4f140800fbec7\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/conversionServer.js\":\"6b68bc68186121b4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flip.js\":\"4c3619bb165e6150\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/flipAttempts.js\":\"a0ae17ecf266faa5\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/pages.js\":\"810811ff98fda971\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/preflight.js\":\"c331418d6a578887\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/reseal.js\":\"cac29f26875b41a4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runConversion.js\":\"9a566441e74b271f\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/runLock.js\":\"5a0bd884c76780d0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealing.js\":\"71c4553b2a1ffcba\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/sealingStage.js\":\"ce48006992fbaf71\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/stage.js\":\"236cdb92b04f834a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/conversion/verifyReseal.js\":\"0a4b47545b058efa\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aad.js\":\"09d1316dc2b64743\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/aead.js\":\"1a211eb2b0a884be\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base32.js\":\"8c8f45a8df6d5bc7\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/base64url.js\":\"dac60316a6f5d609\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/binaryEnvelope.js\":\"50e4c16b84767c19\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/byteAead.js\":\"c01260e7c56a5b0a\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/canary.js\":\"b881f52d98a8747b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentHash.js\":\"3dfb66356ae719b2\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/contentKey.js\":\"28e95ce91660e5bc\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/derivedIdNamespace.js\":\"1c54c77332149a8e\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/envelope.js\":\"5ee55f0351b76482\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/hex.js\":\"e7a649c7f41d1423\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/sha256Hex.js\":\"9c68b39a389bbf85\",\"/knowledge-medium/pr-preview/pr-507/src/sync/crypto/workspaceKey.js\":\"15853864466164c1\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/conversionState.js\":\"4de73aa1b56376b0\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/createEncryptedWorkspace.js\":\"2e3bbac3835c356c\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/pastedKey.js\":\"079284207404c0bb\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e3a71484eedf88b4\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/flows/upgradeWorkspacePin.js\":\"6bd4c024cf3f778b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/keyStore.js\":\"f4c93461eb8ea48b\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/mintWorkspaceKey.js\":\"da18604edb3b62d2\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/modePin.js\":\"dd639d5efa4c0f0f\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/openWorkspaceKeys.js\":\"50052535cd1db7a7\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolveWorkspaceEntry.js\":\"e82ab1bc5d6113bd\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/resolver.js\":\"d4948762f1d9f022\",\"/knowledge-medium/pr-preview/pr-507/src/sync/keys/workspaceAccess.js\":\"c21318fc0ceb9089\",\"/knowledge-medium/pr-preview/pr-507/src/sync/transform.js\":\"f73b1512586ae032\",\"/knowledge-medium/pr-preview/pr-507/src/themeBootDefaults.js\":\"7f9c1ff4905e9bca\",\"/knowledge-medium/pr-preview/pr-507/src/types.js\":\"09bae7a396209fcc\",\"/knowledge-medium/pr-preview/pr-507/src/utils/ClientLocalSettings.js\":\"5c7b37dec8866d0a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/abortableSleep.js\":\"a0e2166aef04c298\",\"/knowledge-medium/pr-preview/pr-507/src/utils/array.js\":\"f2fd6a76ee0d409e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/backlinkAutocomplete.js\":\"b7cbb0a85f4a34dc\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockCrumbs.js\":\"87864195e48774e8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/blockrefAutocomplete.js\":\"fa5b3d381399f5c8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/cadencedIdleJob.js\":\"39484f3dc7788ae1\",\"/knowledge-medium/pr-preview/pr-507/src/utils/callbackSet.js\":\"7f1b30b2942a27d3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/clientId.js\":\"ce237c6fdc087dca\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirror.js\":\"5c1d7add3faff9fa\",\"/knowledge-medium/pr-preview/pr-507/src/utils/codemirrorCompletion.js\":\"ac1b3bf5ca6e98d5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/copy.js\":\"705b84485ff8da3f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/crc32.js\":\"480d773915e47453\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dailyPage.js\":\"968a97c9942b4cc6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensics.js\":\"01a908e732dd211d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dbForensicsHooks.js\":\"2e2c65003b6c6fe6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/deleteBlockThroughUi.js\":\"dea4718d37640519\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dialogs.js\":\"8e859f870a08499b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/dom.js\":\"61b6efe58c033313\",\"/knowledge-medium/pr-preview/pr-507/src/utils/downloadBlob.js\":\"d0ea96fc1d595a51\",\"/knowledge-medium/pr-preview/pr-507/src/utils/drawnWalk.js\":\"d063b3857cd120c7\",\"/knowledge-medium/pr-preview/pr-507/src/utils/exportSqliteDb.js\":\"34d2b226a5241831\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fileSystemAccess.js\":\"42afada6f62574ef\",\"/knowledge-medium/pr-preview/pr-507/src/utils/flipSlide.js\":\"22f5adfe57a29107\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fnv1a.js\":\"af54ddf59719f585\",\"/knowledge-medium/pr-preview/pr-507/src/utils/formatBytes.js\":\"5657f3cb5bdfde02\",\"/knowledge-medium/pr-preview/pr-507/src/utils/fuzzyRank.js\":\"07cc81f1cb43a553\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idbKeyedStore.js\":\"ab58d5fde1923042\",\"/knowledge-medium/pr-preview/pr-507/src/utils/idleCallbackPolyfill.js\":\"4826beeba38d7d97\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardAwareScroll.js\":\"569caaae7dc59c51\",\"/knowledge-medium/pr-preview/pr-507/src/utils/keyboardViewport.js\":\"042c682e8cf09076\",\"/knowledge-medium/pr-preview/pr-507/src/utils/lastWorkspace.js\":\"3b861bcb0f432b72\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutColumns.js\":\"22a96adec124825e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionDom.js\":\"8f204e3b446588c8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/layoutSessionId.js\":\"af2d95d684b05dea\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkClickGestures.js\":\"d29cd7391fa6e9e6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/linkTargetAutocomplete.js\":\"bd03ea2333d66c4b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbCorruption.js\":\"13ae7374c728daea\",\"/knowledge-medium/pr-preview/pr-507/src/utils/localDbRecovery.js\":\"ec38ef17b5157306\",\"/knowledge-medium/pr-preview/pr-507/src/utils/markdownParser.js\":\"220db20cd93c41bb\",\"/knowledge-medium/pr-preview/pr-507/src/utils/memoize.js\":\"2dd3097a39201f98\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameFieldCommit.js\":\"c83c2faa4129c9f3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/nameList.js\":\"87645867cec2b21d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/navigation.js\":\"0cd1ce5cef1f16e4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/omnilinerNamespace.js\":\"b42e17f1b0a1243f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/opfsPageScan.js\":\"a35894cd5957cb88\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelClearance.js\":\"0a6c5acba2c7339d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelHistory.js\":\"c276c51e8c49fd1a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLanes.js\":\"004a596173bacaac\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelLayoutProjection.js\":\"b78cc41c93a261f8\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelScrollAnchor.js\":\"410874446abce6c5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/panelUrlFlags.js\":\"fd1c3a29ec991e0a\",\"/knowledge-medium/pr-preview/pr-507/src/utils/platform.js\":\"764da921516b66ec\",\"/knowledge-medium/pr-preview/pr-507/src/utils/pluralize.js\":\"df659c34fc2711a5\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyCreation.js\":\"50dd501f92149bb0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyNavigation.js\":\"a16a68e06caf5f32\",\"/knowledge-medium/pr-preview/pr-507/src/utils/propertyValueContext.js\":\"5ec90ee13ed23c95\",\"/knowledge-medium/pr-preview/pr-507/src/utils/react.js\":\"ac9e2b0508e6196e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeDate.js\":\"349f3640c041bce3\",\"/knowledge-medium/pr-preview/pr-507/src/utils/relativeTime.js\":\"375e07c7d4ea6599\",\"/knowledge-medium/pr-preview/pr-507/src/utils/renderScope.js\":\"286c0f3dcd042f2b\",\"/knowledge-medium/pr-preview/pr-507/src/utils/resolvedThenable.js\":\"37b48a523d9c6b83\",\"/knowledge-medium/pr-preview/pr-507/src/utils/routing.js\":\"3f01d6a30e997654\",\"/knowledge-medium/pr-preview/pr-507/src/utils/safeMode.js\":\"e4e7cc9b6f0c9c00\",\"/knowledge-medium/pr-preview/pr-507/src/utils/scheduleIdle.js\":\"2a021c388db725ae\",\"/knowledge-medium/pr-preview/pr-507/src/utils/screenWakeLock.js\":\"64ef05bf1908916f\",\"/knowledge-medium/pr-preview/pr-507/src/utils/selection.js\":\"9f967ccda49722b9\",\"/knowledge-medium/pr-preview/pr-507/src/utils/softKeyboardGrab.js\":\"d4badb93fceed9f2\",\"/knowledge-medium/pr-preview/pr-507/src/utils/startupTimeline.js\":\"fe0721542c69a8b4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/state.js\":\"bbdc2abd25569fd0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/string.js\":\"8f88c8dab190b6e0\",\"/knowledge-medium/pr-preview/pr-507/src/utils/surfaceZoom.js\":\"c3b71eb464c3ac48\",\"/knowledge-medium/pr-preview/pr-507/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-507/src/utils/time.js\":\"21a2dd5c4d43cddb\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toast.js\":\"67e1c8df22d674a4\",\"/knowledge-medium/pr-preview/pr-507/src/utils/toggleStore.js\":\"d33fd297dca121ab\",\"/knowledge-medium/pr-preview/pr-507/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/untilStopped.js\":\"14f25f6e33daaaff\",\"/knowledge-medium/pr-preview/pr-507/src/utils/userActivity.js\":\"8b0085eba17e928e\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewTransition.js\":\"f76e1f9c57f5ad70\",\"/knowledge-medium/pr-preview/pr-507/src/utils/viewport.js\":\"729cc5703561c86d\",\"/knowledge-medium/pr-preview/pr-507/src/utils/webLock.js\":\"8501ce7f50f64cca\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceRecovery.js\":\"39463b24b50a06d6\",\"/knowledge-medium/pr-preview/pr-507/src/utils/workspaceSnapshotStore.js\":\"7c1e40f6f0699713\",\"/knowledge-medium/pr-preview/pr-507/src/utils/zipArchive.js\":\"03890b6409baf4c8\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-compiler-runtime.js\":\"03be933cdf19fe4b\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-client.js\":\"dc3fcca04175f2dc\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server-edge.js\":\"acb8bcdf48b9d6fd\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-server.js\":\"6e82cebdb0b3b17e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static-edge.js\":\"5e7e4cdba6ce2461\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-static.js\":\"ca9b55e61d15f5fd\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom-test-utils.js\":\"1e8ae8e511887500\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-dom.js\":\"4d71f4dc9004e39a\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react-jsx-runtime.js\":\"25a8b0f37008ce1d\",\"/knowledge-medium/pr-preview/pr-507/src/vendor/react.js\":\"5f99afbec9fbbdff\",\"/knowledge-medium/pr-preview/pr-507/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-507/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "312c02e2b793-c7fb84f8",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-724/\":\"d1630fbf9be49aac\",\"/knowledge-medium/pr-preview/pr-724/index.html\":\"d1630fbf9be49aac\",\"/knowledge-medium/pr-preview/pr-724/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-724/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-724/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-724/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-724/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-724/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-724/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/pr-preview/pr-724/assets/FacadeVFS-MChph3VK.js\":\"b3b3ecb5eae46cd7\",\"/knowledge-medium/pr-preview/pr-724/assets/OPFSCoopSyncVFS-DHycO98p.js\":\"dc41262ee4f7b72f\",\"/knowledge-medium/pr-preview/pr-724/assets/OPFSWriteAheadVFS-Cs9vw9tG.js\":\"79e994efbe70977a\",\"/knowledge-medium/pr-preview/pr-724/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-724/assets/wa-sqlite-D7l4bcFN.js\":\"dfe51a447b452323\",\"/knowledge-medium/pr-preview/pr-724/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-724/assets/wa-sqlite-async-Du0maHti.js\":\"9ca5c6ac9b321bb5\",\"/knowledge-medium/pr-preview/pr-724/assets/worker-PLKmNmqv.js\":\"0ff6b81119dac1d8\",\"/knowledge-medium/pr-preview/pr-724/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/pr-preview/pr-724/chunks/app-DOviUXGM.js\":\"67e4d8dd70ae1417\",\"/knowledge-medium/pr-preview/pr-724/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/pr-preview/pr-724/index.js\":\"88586a2e9c1ec1fe\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-724/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-724/assets/AccessHandlePoolVFS-CyY4r8so.js\":\"e7632ecf27a2d702\",\"/knowledge-medium/pr-preview/pr-724/assets/IDBBatchAtomicVFS-CVdPnvAE.js\":\"11dd44f56d53193c\",\"/knowledge-medium/pr-preview/pr-724/assets/MemoryVFS-BU1Bxgx7.js\":\"d4d39b2b905f33c7\",\"/knowledge-medium/pr-preview/pr-724/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-724/assets/mc-wa-sqlite-Dx68JYd4.js\":\"249f647c260a9487\",\"/knowledge-medium/pr-preview/pr-724/assets/mc-wa-sqlite-async-DZkF6qbt.js\":\"649dc2609ffe3210\",\"/knowledge-medium/pr-preview/pr-724/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-724/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/pr-preview/pr-724/chunks/AccessHandlePoolVFS-B0CjflGA.js\":\"7e34590e033224ef\",\"/knowledge-medium/pr-preview/pr-724/chunks/FacadeVFS-C_5S39yc.js\":\"29ab5a748085c6d0\",\"/knowledge-medium/pr-preview/pr-724/chunks/IDBBatchAtomicVFS-D8_qCOT5.js\":\"79a18fbc1e05d33b\",\"/knowledge-medium/pr-preview/pr-724/chunks/MemoryVFS-BUmaRa2d.js\":\"a2ca39b63137f526\",\"/knowledge-medium/pr-preview/pr-724/chunks/OPFSCoopSyncVFS-BQHZ2tko.js\":\"fbd1997848ce8372\",\"/knowledge-medium/pr-preview/pr-724/chunks/OPFSWriteAheadVFS-DJer6G3B.js\":\"24a45bc2878a8064\",\"/knowledge-medium/pr-preview/pr-724/chunks/Preview-D9bhj3bu.js\":\"73328ddb2c7a810d\",\"/knowledge-medium/pr-preview/pr-724/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/pr-preview/pr-724/chunks/card-LXiCtu0N.js\":\"47b7444ce2f421ef\",\"/knowledge-medium/pr-preview/pr-724/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/pr-preview/pr-724/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/pr-preview/pr-724/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/pr-preview/pr-724/chunks/dist-bjsZ2UHw.js\":\"bcde6f7abcc1fd47\",\"/knowledge-medium/pr-preview/pr-724/chunks/freezeExtensionImports-Dic5krwg.js\":\"f435b526809a2635\",\"/knowledge-medium/pr-preview/pr-724/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/pr-preview/pr-724/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/pr-preview/pr-724/chunks/mc-wa-sqlite-Dw1tPMEM.js\":\"10e6012ee8bd1b51\",\"/knowledge-medium/pr-preview/pr-724/chunks/mc-wa-sqlite-async-C9FS7djj.js\":\"764c0aaddde2fae0\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-BEulpawR.js\":\"ea30bee4dd35897e\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-BOOObjci.js\":\"1698597f8c587335\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-C3UOpI9I.js\":\"752978b292a11c88\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-C_Jc50qI.js\":\"458a7e998752a42c\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-Cfg4utvi.js\":\"b13026275e4b5b53\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-HJ5_6Np_.js\":\"bcb9cbc4ec8881cc\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-dom-server-legacy.browser.production-D0rwLMEL.js\":\"27c130b2ffe23d3d\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-dom-server.browser.production-BbfMLFUC.js\":\"e44395e975ec17c3\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-dom-server.edge.production-BHq_OAR4.js\":\"ad0d9a3b1335ecc0\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-jZKMyMN-.js\":\"3a6533cfa7bda338\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-w9KqDohM.js\":\"5fd78b7fde5abd23\",\"/knowledge-medium/pr-preview/pr-724/chunks/server.browser-Bodyt3e1.js\":\"ddc86d25ae06f689\",\"/knowledge-medium/pr-preview/pr-724/chunks/textarea-AjnXH58B.js\":\"1f7704a387324687\",\"/knowledge-medium/pr-preview/pr-724/chunks/ui-C5oGEcU6.js\":\"cac00032e2dbe085\",\"/knowledge-medium/pr-preview/pr-724/chunks/wa-sqlite-Bs78VVHd.js\":\"c04631d8d902cc0b\",\"/knowledge-medium/pr-preview/pr-724/chunks/wa-sqlite-async-Bwunm-OE.js\":\"b93e31e955e28713\",\"/knowledge-medium/pr-preview/pr-724/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/pr-preview/pr-724/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/pr-preview/pr-724/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-724/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-724/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-724/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-724/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-724/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-724/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-724/src/App.js\":\"23b064991f661dbf\",\"/knowledge-medium/pr-preview/pr-724/src/appUpdate.js\":\"6de8e51bbd614b81\",\"/knowledge-medium/pr-preview/pr-724/src/appVersion.js\":\"4416bd8b805af6dd\",\"/knowledge-medium/pr-preview/pr-724/src/bootstrap/initialLayout.js\":\"c3c58987ec8c0152\",\"/knowledge-medium/pr-preview/pr-724/src/bootstrap/openWorkspaceData.js\":\"3c75f50e29c4e6a3\",\"/knowledge-medium/pr-preview/pr-724/src/bootstrap/resolveWorkspace.js\":\"f6379562822a1011\",\"/knowledge-medium/pr-preview/pr-724/src/bootstrap/workspaceBootstrap.js\":\"49b4fb168e32b891\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockComponent.js\":\"92d12e9e5ea31922\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockCrumbs.js\":\"b7b94902be9cff76\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockEditor.js\":\"b0dc14875b75a3e4\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockLoadingPlaceholder.js\":\"4842d7a1827cc414\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockProperties.js\":\"293d110126a3b27b\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockSearchPicker.js\":\"95d6f239e95e43bf\",\"/knowledge-medium/pr-preview/pr-724/src/components/ConfirmBulkDeleteDialog.js\":\"202a3cff0392df28\",\"/knowledge-medium/pr-preview/pr-724/src/components/DividerHandle.js\":\"fa61003a32ff346a\",\"/knowledge-medium/pr-preview/pr-724/src/components/DraftEditor.js\":\"424daa50e6cf2cee\",\"/knowledge-medium/pr-preview/pr-724/src/components/GutterPill.js\":\"8179d51f601fefc4\",\"/knowledge-medium/pr-preview/pr-724/src/components/Header.js\":\"db59acc98762e40e\",\"/knowledge-medium/pr-preview/pr-724/src/components/LazyBlockComponent.js\":\"f77b2708a11735fa\",\"/knowledge-medium/pr-preview/pr-724/src/components/Login.js\":\"5c51cd624da070b2\",\"/knowledge-medium/pr-preview/pr-724/src/components/ZoomableSurface.js\":\"80195edfeff99eef\",\"/knowledge-medium/pr-preview/pr-724/src/components/editModeKeepalive.js\":\"916771f3df67d4fd\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyDisplay/PropertyDisplayScope.js\":\"419424b0091d1262\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"0fd8446af1acbcc4\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/RefPropertyEditor.js\":\"f9218c0d80b64cb8\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/RefTargetTypePicker.js\":\"ed75f9fd447de6d1\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/SelectPropertyEditor.js\":\"c18872909c6ed6cc\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/TypesPropertyEditor.js\":\"e4a57ec9330296e2\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/defaults.js\":\"775f544fb94d0c2a\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/kernelValuePresets.js\":\"7fbf38042aed7f92\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/selectablePresets.js\":\"37850e9f3d2ac842\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/typesPropertyUi.js\":\"0c63c6a5eb891f4d\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/AddPropertyForm.js\":\"cd58a10d499416ec\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/PropertyPicker.js\":\"2a6049d871d6f703\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/PropertyRow.js\":\"f46ebbaf4dd42ca4\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/Rows.js\":\"00bf909db697bf37\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/actions.js\":\"bad87a92ccdf8592\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/declarationOnly.js\":\"cdb5ded29957cd0c\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/layout.js\":\"bd35c6289f1d7713\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/model.js\":\"76cb399e002e6f4c\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/shapeUi.js\":\"251b34fbfdc654f7\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/shapes.js\":\"8751d8a73faab610\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/usePropertyEditingActivation.js\":\"c48e348081f69803\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/visibility.js\":\"4c49786c9f170c73\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanelSections.js\":\"ea44be68a9be0a51\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/BlockEmbed.js\":\"903af984131695f9\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/BlockLink.js\":\"a9a93b0e8104b715\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/BlockRef.js\":\"d4b85b7c6f43ff37\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/CompactReferenceLink.js\":\"37f7dc940d437e84\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/ReferenceLink.js\":\"8b5e4d8a2cc77d44\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/cycleGuard.js\":\"0babfb4ec8ca5f3f\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/cycleGuardContext.js\":\"509631b11aff6904\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/linkInteraction.js\":\"fcd81242ceaf36a0\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/referenceLayout.js\":\"f5c95d8e533ed5a0\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/useBlockRefAncestors.js\":\"fd9486f0869cc2c3\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BlockGutter.js\":\"cd8c18c544beed3a\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BlockInfoDialog.js\":\"ce6958dd1c9a9e5f\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BlockReadText.js\":\"c80b9c714616ab1c\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BlockTypeBlockRenderer.js\":\"7b98b367d9193dc8\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BulletHoverCard.js\":\"416f5165560d9f3a\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/CodeMirrorContentRenderer.js\":\"b9c5728452d8a756\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"91b24a805d7be077\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/ColumnResizeHandles.js\":\"24c9c2353a8a2387\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"20f623fc0953a959\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/DefaultBlockRenderer.js\":\"7ebe319f7ecb0da5\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/LayoutRenderer.js\":\"a5d999b4da843184\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/MarkdownContentRenderer.js\":\"10863d2f265f31d7\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/MissingDataRenderer.js\":\"e92178b1927c3f2f\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/PanelRenderer.js\":\"8e16e8045c82dc31\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/PropertySchemaBlockRenderer.js\":\"88e561da14d330da\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/TopLevelRenderer.js\":\"f55078040443afb8\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/blockGutterMode.js\":\"32551c94f308daf4\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/blockTitleText.js\":\"2f6a3c092faf4f32\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/fieldCreationKeydown.js\":\"82bbca74aac9bc81\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/layoutRootContext.js\":\"f8b31920de8c1979\",\"/knowledge-medium/pr-preview/pr-724/src/components/typeChip/TypeChip.js\":\"18ad1d615bbfe7c6\",\"/knowledge-medium/pr-preview/pr-724/src/components/typeChip/chipStyle.js\":\"54603a3f6967743a\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/anchored-floating.js\":\"f66102fe9be296fa\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/button.js\":\"e28a081b40a5d96d\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/card.js\":\"5bfaf82024bfe080\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/checkbox.js\":\"422da8bf46c90e8c\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/collapsible.js\":\"78a5877388f5a2af\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/command.js\":\"936b8954f8d0c9bd\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/context-menu.js\":\"47987b2ba7cc4a74\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/dialog.js\":\"5036f7d26effb80f\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/dropdown-menu.js\":\"dd24e78f2a8de275\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/floating-listbox.js\":\"83a3e4c3420a3be9\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/index.js\":\"317d50d1d9f34a9b\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/input.js\":\"69b1a08526abecbe\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/kbd.js\":\"eef15e62893ea48c\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/label.js\":\"5cee964aa7010550\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/textarea.js\":\"58eb42452185d103\",\"/knowledge-medium/pr-preview/pr-724/src/components/useEditModeYieldKeepalive.js\":\"5d781dcb244714c4\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/BootFallback.js\":\"524d933764364e32\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/FocusedRowLazyMount.js\":\"14a47994c3fd36b8\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/LazyViewportMount.js\":\"87ad86db856cbbd6\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/LocalDbCorruptionFallback.js\":\"165b0926015f5684\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/error.js\":\"81b28ffe784e1f81\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/lazyMountRegistry.js\":\"1d1e64737825fc0f\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/suspense.js\":\"9cdd6798be8a7f7b\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/CreateWorkspaceDialog.js\":\"2721391e018701b3\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/PendingInvitations.js\":\"eb38fe2016cf2741\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/SyncProgress.js\":\"b7e55c2dc7645eab\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/UnlockProgress.js\":\"1b07020eb806f8c1\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/WorkspaceKeyGate.js\":\"cfdce83703925bb3\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/WorkspaceSettingsDialog.js\":\"949d6e36cb7b8e83\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/WorkspaceSwitcher.js\":\"c2deb2c650e898be\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/WorkspaceSyncGate.js\":\"fe83630fc4500c68\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/ConversionFlow.js\":\"b5234573ebeeda2d\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/ConversionFlowHost.js\":\"62cb9d16f6e098f1\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/EncryptionSection.js\":\"248e7110b139ddb2\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/attachmentPrompts.js\":\"28453e37d9bcb685\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/bundleFolderPrompts.js\":\"e34c32e43d7b578f\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/conversionFlowDeps.js\":\"65e4684b4ea96d59\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/conversionFlowStore.js\":\"62c4ed3459e16d81\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/flowUi.js\":\"cea6ea24e09c7474\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/useConversionRun.js\":\"f8034e8a168b4d14\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/keyUi.js\":\"b8e9f4b64554f6a3\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/useCloseOnKeyLoss.js\":\"ca461fd028cd7a2c\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/useCloseOnServerE2ee.js\":\"87bbc56d8dedeeda\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/workspaceUnlocked.js\":\"69f0aef915b1116e\",\"/knowledge-medium/pr-preview/pr-724/src/context/backgroundSubtree.js\":\"635e5d9fea600bb8\",\"/knowledge-medium/pr-preview/pr-724/src/context/block.js\":\"4ae6f6af10b89f7a\",\"/knowledge-medium/pr-preview/pr-724/src/context/layoutWsContext.js\":\"e9b8a70d929c26e5\",\"/knowledge-medium/pr-preview/pr-724/src/context/propertyDisplay.js\":\"c7a0d5840d7fd3fc\",\"/knowledge-medium/pr-preview/pr-724/src/context/repo.js\":\"2264d4c2dbb59e13\",\"/knowledge-medium/pr-preview/pr-724/src/data/aliasClaim.js\":\"80468950f6097f27\",\"/knowledge-medium/pr-preview/pr-724/src/data/aliasSeatNamespace.js\":\"9ef5b296b1a5ac54\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/blockData.js\":\"32c06a05e0665301\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/blockType.js\":\"ac75561454ee1394\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/changeScope.js\":\"1704cc5e88c8c6b1\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/codecs.js\":\"3d43efd2e86157d8\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/derivedData.js\":\"6591ba9d21c0b079\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/errors.js\":\"47d97e8ac8a388bb\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/events.js\":\"ccdf7a284ac884b5\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/handle.js\":\"91f0c3a307805e37\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/index.js\":\"cef922b7dad45e52\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/mutator.js\":\"f36b796f3908d935\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/processor.js\":\"3113b750daf1ba51\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/propertySchema.js\":\"33c14fa886027240\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/query.js\":\"eb5305b1281be580\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/sameTxProcessor.js\":\"1b90bc4a40b46f25\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/schema.js\":\"91f0c3a307805e37\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/tx.js\":\"91f0c3a307805e37\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/typedBlockQuery.js\":\"3d483d9949ad1528\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/user.js\":\"d1c31ddacfe3326e\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/valuePresetCore.js\":\"06202f27e3fbb4ea\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/valuePresets.js\":\"6ba04a2792b04594\",\"/knowledge-medium/pr-preview/pr-724/src/data/attachmentCleanerIOVerb.js\":\"a12272f3635f8901\",\"/knowledge-medium/pr-preview/pr-724/src/data/block.js\":\"12fe9b3d4cdf9603\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockCache.js\":\"318565119b5e2726\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockId.js\":\"db0da069f075b423\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockLiveness.js\":\"731b95365c6c9499\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockMerge.js\":\"f41dd844f0cfb7e6\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockSchema.js\":\"74776fc3eb2b8055\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockTypeLookup.js\":\"b3c5cdcfa6d0c8b6\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockTypes.js\":\"e212a71743fbc147\",\"/knowledge-medium/pr-preview/pr-724/src/data/childrenView.js\":\"84d746678eb905b4\",\"/knowledge-medium/pr-preview/pr-724/src/data/clientContext.js\":\"89d9d416fb4d0b09\",\"/knowledge-medium/pr-preview/pr-724/src/data/dbFileSiblings.js\":\"f4933ea933adfd88\",\"/knowledge-medium/pr-preview/pr-724/src/data/definitionSeeds.js\":\"50637d73e6071e5d\",\"/knowledge-medium/pr-preview/pr-724/src/data/derivedIds.js\":\"a4dcfdc1b0f24baa\",\"/knowledge-medium/pr-preview/pr-724/src/data/drawnSubtree.js\":\"bd93131b3d72fae8\",\"/knowledge-medium/pr-preview/pr-724/src/data/facetBridge.js\":\"65eab86f6f204bd7\",\"/knowledge-medium/pr-preview/pr-724/src/data/facets.js\":\"7a11da5481768190\",\"/knowledge-medium/pr-preview/pr-724/src/data/globalState.js\":\"2893f24f9d842d7c\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/aliasClaimRederiveProcessor.js\":\"6f2a7512ece8dbab\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/ancestorBatch.js\":\"1e0b1d5adb363a80\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/blockTypeTypeifyProcessor.js\":\"0420a8bbd6ef0594\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/clientSchema.js\":\"745f8800245855b1\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/commitPipeline.js\":\"488beda40344765e\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/devAssertions.js\":\"e75ae92cb80d4b7b\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/firstSync.js\":\"8a54b8b786ec82c9\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/freshInitialLoad.js\":\"c189eee5c2a18002\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/graphBackfillClaim.js\":\"617bc2c9cc70c979\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/handleStore.js\":\"7ae8637295f7e7a6\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/idleMarkerJobs.js\":\"fb7a389860a22db6\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/initialDownload.js\":\"16d3328316f132d0\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/initializeClientDatabase.js\":\"2686be8329e1e58c\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/jsonCanonical.js\":\"6be0bf8f8f7b7f60\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/kernelInvalidation.js\":\"af378627850cc890\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/kernelProcessors.js\":\"a580cf56f01429de\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/kernelQueries.js\":\"8b5d30021d079168\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/mergeTypeMembershipProcessor.js\":\"3b7508dc0f27d3d3\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/normalizeReferencesProcessor.js\":\"11d8320c95fbce51\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/poolInstrumentation.js\":\"57ada5d1171f593f\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/processorRunner.js\":\"ba5e840cea8db727\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyCellBackfill.js\":\"b65dc2370c836813\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyChildMint.js\":\"5b2ca21ef83976ad\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyChildrenProcessor.js\":\"b1e913dfe2535d3c\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyDefinitionChangeProcessor.js\":\"61fa16a16b78d0bb\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyDefinitionSynthesis.js\":\"fa523f8f720f9e18\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyKeyScan.js\":\"881869b083ea40de\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertySchemaResolution.js\":\"cc271a0ad79d5f38\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyValueEdits.js\":\"ba857da4fb67612e\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/raiseProtocol.js\":\"bac77f9935584638\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/readBatch.js\":\"e83db270f0d06821\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/refProjection.js\":\"4f130253fb18f188\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/referenceTargetLookups.js\":\"1ef209b4b7b4fd9e\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/referenceTargetProcessor.js\":\"69f7d9e6b3e1e18b\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/replayMerge.js\":\"be701ac1beb410fd\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/sqlBinds.js\":\"60001ea5d5d3cc71\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1d0d1c42948145c2\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/arrivalProcessors.js\":\"25b2aba409279f44\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/invalidate.js\":\"ed7720841c3c8b4c\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/materialize.js\":\"1a5003d28e135837\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/observer.js\":\"617479d319679889\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/reconcile.js\":\"5365fd17339be4d5\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/timingMetrics.js\":\"bcdc26ce05d1f33a\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/treeQueries.js\":\"0e279a2f4f227434\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/txEngine.js\":\"3e061abe4a4ed764\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/txSnapshots.js\":\"f50a392713d54f4d\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/typedBlockQuery.js\":\"982e6bc5f9c378bf\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/undoManager.js\":\"c1f6290fa207e483\",\"/knowledge-medium/pr-preview/pr-724/src/data/invalidation.js\":\"2c94c5dddc36bce4\",\"/knowledge-medium/pr-preview/pr-724/src/data/kernelDataExtension.js\":\"bf9478ff15d8a310\",\"/knowledge-medium/pr-preview/pr-724/src/data/kernelPage.js\":\"cfc4d8fe59dbb222\",\"/knowledge-medium/pr-preview/pr-724/src/data/kernelValuePresetCores.js\":\"3a4a0e2d342390b6\",\"/knowledge-medium/pr-preview/pr-724/src/data/localDbCorruptionSignal.js\":\"613eab4c54a13cfb\",\"/knowledge-medium/pr-preview/pr-724/src/data/localDbStorage.js\":\"30039793e9d1f5e5\",\"/knowledge-medium/pr-preview/pr-724/src/data/localDbVfs.js\":\"2086194fb2cc88b6\",\"/knowledge-medium/pr-preview/pr-724/src/data/localSchema.js\":\"9082fc9a8563fb70\",\"/knowledge-medium/pr-preview/pr-724/src/data/maintenance.js\":\"bbb42eca8cf86807\",\"/knowledge-medium/pr-preview/pr-724/src/data/mergeProperties.js\":\"6457385d29d131bd\",\"/knowledge-medium/pr-preview/pr-724/src/data/metricsConsoleHook.js\":\"dd85e29f17ed7d88\",\"/knowledge-medium/pr-preview/pr-724/src/data/migrationsPage.js\":\"67d13c971e45545c\",\"/knowledge-medium/pr-preview/pr-724/src/data/mutators.js\":\"5fb9254e127ba82a\",\"/knowledge-medium/pr-preview/pr-724/src/data/orderKey.js\":\"0b02525128f9d044\",\"/knowledge-medium/pr-preview/pr-724/src/data/orderKeyPlacement.js\":\"9699d7bc9e1aae55\",\"/knowledge-medium/pr-preview/pr-724/src/data/outlineSurface.js\":\"d1ff32a38d30e2db\",\"/knowledge-medium/pr-preview/pr-724/src/data/pendingEditorContent.js\":\"e3138ffbe2c7b85b\",\"/knowledge-medium/pr-preview/pr-724/src/data/pendingUploadsSql.js\":\"c6d74f6b680d36ba\",\"/knowledge-medium/pr-preview/pr-724/src/data/pluginStateExtensions.js\":\"45086817f5581f99\",\"/knowledge-medium/pr-preview/pr-724/src/data/powerSyncLogger.js\":\"080798b21f1b79db\",\"/knowledge-medium/pr-preview/pr-724/src/data/projectorRuntime.js\":\"51f36db20b7e726e\",\"/knowledge-medium/pr-preview/pr-724/src/data/properties.js\":\"dc4001c38c5f6baf\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertiesPage.js\":\"be209ef4252ea3a6\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyChildren.js\":\"9b73b87dcc2887bb\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyDefinitionFanout.js\":\"14b94c0e9319583e\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyDefinitionMetadata.js\":\"ac1b13d0c211a8da\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyDefinitionRegistry.js\":\"8f0c5fc1853c5a52\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyDisplayMode.js\":\"f87d376553aa1f69\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyRowCreation.js\":\"f43a1361574abcbe\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertySchemaCreation.js\":\"3e5efe9bca8d6eff\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertySeeds.js\":\"367fa2b894a65388\",\"/knowledge-medium/pr-preview/pr-724/src/data/recentsPage.js\":\"0668170a701fe0bf\",\"/knowledge-medium/pr-preview/pr-724/src/data/refTargetComparableProperty.js\":\"870a4b56fc8c4da5\",\"/knowledge-medium/pr-preview/pr-724/src/data/referenceBlock.js\":\"a0444c1d57f2ce05\",\"/knowledge-medium/pr-preview/pr-724/src/data/rejectedUploads.js\":\"1efb13c8f78ba767\",\"/knowledge-medium/pr-preview/pr-724/src/data/releasePowerSyncConnection.js\":\"08f8f1bfc10d7515\",\"/knowledge-medium/pr-preview/pr-724/src/data/repo.js\":\"8a3663c31eb6fbbe\",\"/knowledge-medium/pr-preview/pr-724/src/data/repoProvider.js\":\"33d86ad82b656008\",\"/knowledge-medium/pr-preview/pr-724/src/data/rowProperty.js\":\"14a3a5f7e3ddb850\",\"/knowledge-medium/pr-preview/pr-724/src/data/searchFilter.js\":\"444c804643673a9f\",\"/knowledge-medium/pr-preview/pr-724/src/data/seedIdentityLedger.js\":\"63be7c8ef9b8c1bc\",\"/knowledge-medium/pr-preview/pr-724/src/data/stateBlocks.js\":\"392b10e2d6c431b0\",\"/knowledge-medium/pr-preview/pr-724/src/data/structuralEditPolicy.js\":\"fe1c0e19350b6cc0\",\"/knowledge-medium/pr-preview/pr-724/src/data/structuralInsert.js\":\"e25cffc8558894b2\",\"/knowledge-medium/pr-preview/pr-724/src/data/subtreeDelete.js\":\"1339205c90bf7996\",\"/knowledge-medium/pr-preview/pr-724/src/data/syncStreamLock.js\":\"827eb60dcdec9777\",\"/knowledge-medium/pr-preview/pr-724/src/data/syncedTableSqlRecognizer.js\":\"1d8c21dacd7a38d4\",\"/knowledge-medium/pr-preview/pr-724/src/data/syncedTableWriteGuard.js\":\"26d722910ec61d7f\",\"/knowledge-medium/pr-preview/pr-724/src/data/targets.js\":\"0a2c4f689c6ba00d\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeColors.js\":\"281e80670f32c964\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeDefinitionMetadata.js\":\"1ba794caae2b7fbf\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeDefinitionRegistry.js\":\"7397c48f4750d1ac\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeExtraction.js\":\"7a83be2c877b85d8\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeInitialValues.js\":\"c462c3648fc2da38\",\"/knowledge-medium/pr-preview/pr-724/src/data/typePropertyGroups.js\":\"e4049a70dc2894ae\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeSeeds.js\":\"7df668c134c66a6a\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeTagger.js\":\"189ea134f879981e\",\"/knowledge-medium/pr-preview/pr-724/src/data/typedRecords.js\":\"b4466f211459a337\",\"/knowledge-medium/pr-preview/pr-724/src/data/typesPage.js\":\"6d058595c624eb40\",\"/knowledge-medium/pr-preview/pr-724/src/data/userPrefs.js\":\"7c6d44d048fd9ac3\",\"/knowledge-medium/pr-preview/pr-724/src/data/userSchemasService.js\":\"2f65418ce53ba95b\",\"/knowledge-medium/pr-preview/pr-724/src/data/userTypesService.js\":\"e3062fcab501938f\",\"/knowledge-medium/pr-preview/pr-724/src/data/valuePresetRegistry.js\":\"2d54fc4f7abb3864\",\"/knowledge-medium/pr-preview/pr-724/src/data/visibleChildren.js\":\"2f7570ff7f0294ab\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaceConversion.js\":\"1b7936479ca479db\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaceFirstSync.js\":\"34cd4e2f5bb018a9\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaceIdNamespace.js\":\"79942c62cddb0721\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaceSchema.js\":\"8fab29451b2bca3b\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaces.js\":\"f0c0f626f6e58954\",\"/knowledge-medium/pr-preview/pr-724/src/data/writeAheadLog.js\":\"8ff6bfc10b4e8d54\",\"/knowledge-medium/pr-preview/pr-724/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-724/src/editor/BlockPasteShellDecorator.js\":\"06d863a26fbd498e\",\"/knowledge-medium/pr-preview/pr-724/src/editor/atTrigger.js\":\"d58675b9aaf825fe\",\"/knowledge-medium/pr-preview/pr-724/src/editor/autocomplete.js\":\"472b59609cc5b87c\",\"/knowledge-medium/pr-preview/pr-724/src/editor/codeMirrorExtensions.js\":\"ac70860b66c40d85\",\"/knowledge-medium/pr-preview/pr-724/src/editor/contentFlush.js\":\"00faa4a0dd6ec9b3\",\"/knowledge-medium/pr-preview/pr-724/src/editor/defaultInteractions.js\":\"bbedfea930aa3ee5\",\"/knowledge-medium/pr-preview/pr-724/src/editor/editSettleSignal.js\":\"5476ebfa9c1f8306\",\"/knowledge-medium/pr-preview/pr-724/src/editor/insertImage.js\":\"0647def5b78c2703\",\"/knowledge-medium/pr-preview/pr-724/src/editor/referenceCompletionRange.js\":\"47ec86916c9dd341\",\"/knowledge-medium/pr-preview/pr-724/src/editor/referenceTargetTypes.js\":\"cddc35da458415e4\",\"/knowledge-medium/pr-preview/pr-724/src/editor/syntaxContext.js\":\"957e5e8efb3e23fc\",\"/knowledge-medium/pr-preview/pr-724/src/editor/triggerMatch.js\":\"6b615ea6f6e6eac9\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/AppRuntimeProvider.js\":\"b52f21937d67c77f\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/BlockFocusShellDecorator.js\":\"6e302c63ada493e1\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/ExtensionRenderBoundary.js\":\"2154890a711a74ce\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/PanelContentRecovery.js\":\"19f8f50b88b6563f\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/apiCatalog.js\":\"dfdd0849a99fd7d8\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/appRuntimeController.js\":\"44d50e5d9584274c\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/approveExtensionHere.js\":\"7d7aefa03c3f0fe5\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/armedCutAppMount.js\":\"3c6568c3e655a654\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/batchableKeyedStore.js\":\"4bc710fda2d7f28a\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/blockInteraction.js\":\"79630f255990b860\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/blockSelectionAction.js\":\"88193e1936d82a67\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/buildApprovalRecord.js\":\"6f489587be5169ff\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/compileExtensionModule.js\":\"afd844003644c467\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/compiledModuleCache.js\":\"f5424f01e0e5b351\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/continuousGestures.js\":\"8482de6387eee94d\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/core.js\":\"105cfbf295f204b1\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/defaultRenderers.js\":\"a566dfa9a8879e58\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/definitionFanoutAppMount.js\":\"ee51144bc3f59936\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/dialogAppMount.js\":\"e240ebeec0ba2a80\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/dynamicExtensionSeeds.js\":\"4b780076e9df8ee2\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/dynamicExtensions.js\":\"d67a94a603290b66\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/exampleExtensions.js\":\"39288bbb574e7549\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionApprovalStatus.js\":\"bc954265821f5c2f\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionImportPolicy.js\":\"ae0ec1f10b4e0041\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionLoadErrorToast.js\":\"d1cae8e4936b53fc\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionLoadErrors.js\":\"f7322d194073b6d9\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionLookup.js\":\"2d12a188e417f220\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionToggles.js\":\"4459453b0a520520\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionUtilitiesCss.js\":\"fa125614a0a56879\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/kernelPageDeletionGuard.js\":\"913ba0c1fdbefe4a\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/liveRuntime.js\":\"e8ac62d73905befc\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/normalizeExtensionSource.js\":\"4feb636d33880099\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/openExtensionsSettings.js\":\"7309ed6748b6ba1f\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/overridesCache.js\":\"428e2a3a52349ecc\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/pluginIds.js\":\"f7e32b084fb2ad4d\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/processorRejectionToast.js\":\"12bb02738f1e7aeb\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/runtimeActions.js\":\"367f56804762540c\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/runtimeContext.js\":\"88ab9e46ac6247b4\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/staticAppExtensions.js\":\"c16dd501983dbf41\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/staticDataExtensions.js\":\"9b9fde5a851c6b56\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/toastAppMount.js\":\"9e53a3b7d0eeb44c\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/transpileExtension.js\":\"be1d8a32e3dab578\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/useOverrides.js\":\"f57bea49b2b9d2e1\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/useShortcutSurfaceActivations.js\":\"c54f9cb832587672\",\"/knowledge-medium/pr-preview/pr-724/src/facets/discoverToggleTree.js\":\"0d32bc767af102f3\",\"/knowledge-medium/pr-preview/pr-724/src/facets/facet.js\":\"2290e913e5b4db32\",\"/knowledge-medium/pr-preview/pr-724/src/facets/resolveAppRuntime.js\":\"19e61e2f4b28055a\",\"/knowledge-medium/pr-preview/pr-724/src/facets/runtimeEvents.js\":\"331d0d4b7ea181e3\",\"/knowledge-medium/pr-preview/pr-724/src/facets/togglable.js\":\"14b1956e390d3fb1\",\"/knowledge-medium/pr-preview/pr-724/src/facets/variantFacet.js\":\"d736df923cd738ec\",\"/knowledge-medium/pr-preview/pr-724/src/facets/verbFacet.js\":\"d6508be9722c3c21\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/block.js\":\"c86334ff98fb70db\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/focusedChild.js\":\"2dd8a692fb63d09f\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/propertySchemas.js\":\"f1012efbcd23b45b\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/typeRegistry.js\":\"91f7c1e30a6734a1\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useAncestorCrumbs.js\":\"54c5d107edf7b2ce\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useAutocompleteListbox.js\":\"9600e6aa3a461c8c\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useDebouncedSearch.js\":\"611ec91c26a51b1a\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useDebouncedValue.js\":\"f78edd7adfd151a5\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useFacetValue.js\":\"e2ad1c0fd4a366d1\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useIsFocalRender.js\":\"36e5f366ff9a29c4\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useIsReadOnly.js\":\"c2ab91bdbcf43e98\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useMaterializeBacklog.js\":\"2106386f332e8274\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useMinuteClock.js\":\"a9644379f9ec35eb\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/usePanelLayoutProjection.js\":\"4d4f76e3219baa7c\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/usePendingInvitations.js\":\"b9b78e04a53596f5\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useRendererRegistry.js\":\"e3961b6604fd542b\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useRetainedFieldRows.js\":\"b1e9b56c0fc81a70\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useWorkspaces.js\":\"b802793e0fb0ac62\",\"/knowledge-medium/pr-preview/pr-724/src/lib/utils.js\":\"86a9975e3c5c3f88\",\"/knowledge-medium/pr-preview/pr-724/src/main.js\":\"d6a4938ff77b85db\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/MarkdownImage.js\":\"20970d568bd8dafb\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/blockSeparators.js\":\"709b0f67b716aeac\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/context.js\":\"ab439c405f1d264e\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/defaultMarkdownExtension.js\":\"dd238f735495365a\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/extensions.js\":\"0b28da428b67ddc7\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/renderMarkdownHtml.js\":\"2819b6a0e0935db1\",\"/knowledge-medium/pr-preview/pr-724/src/minimal-editor.js\":\"19afd5c30dd61365\",\"/knowledge-medium/pr-preview/pr-724/src/paste/armedCut.js\":\"b8d53db9db21863d\",\"/knowledge-medium/pr-preview/pr-724/src/paste/captureMediaVerb.js\":\"dead033e45c45eff\",\"/knowledge-medium/pr-preview/pr-724/src/paste/clipboard.js\":\"8891b55ced91352f\",\"/knowledge-medium/pr-preview/pr-724/src/paste/decision.js\":\"886a164476812cad\",\"/knowledge-medium/pr-preview/pr-724/src/paste/operations.js\":\"63c1cc0188778c8f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/account-header/AccountHeaderItem.js\":\"d458768ae5c59506\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/account-header/index.js\":\"b607e36e115570e7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"078831eb8fd4d4d6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/askAgent.js\":\"7af3ef965e3de81c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/askedStore.js\":\"17d571ece66968c0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ccb82d7eae17725a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/chipState.js\":\"95a2fdcd469a937b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/dataExtension.js\":\"49ffc3a79350eec1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/index.js\":\"261a107b95d24d6d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"8b182b20e5447ed8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/retryAgent.js\":\"45ae7f510e91bc94\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/schema.js\":\"d793bb73d592e308\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/AgentTokensDialog.js\":\"5ead32b8d2e537cc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a473ea9b90f1d6e2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/addMedia.js\":\"a2f5af812745d3b3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/backlinks.js\":\"04c7ea765efa6b38\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/block.js\":\"41561fac3d04ada7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/context.js\":\"8c9714866990f203\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/displayIds.js\":\"2118c7a5a9a976e6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/index.js\":\"1768fb79e5b96439\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/outline.js\":\"1a419ddb2f128c26\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/properties.js\":\"f42599c95dcecdc6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/refs.js\":\"639d83c8f04c8dd3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"97005bf11f16f723\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/search.js\":\"4178fddb4a1a40bf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/shared.js\":\"d11ff390604b6aa2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"4e01c6d4c664a201\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/text.js\":\"35a9b12abb92bba0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentWrites.js\":\"e541af7d34972ff2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/authoringCatalog.js\":\"b88f6568e96ca6c2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/blockRefTargets.js\":\"5d55dc4f688237e5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/bridge.js\":\"38452d671e769785\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/bridgeLoop.js\":\"771433e4c74a51ff\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/changeHistory.js\":\"14f6af68c5f56a32\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/commands.js\":\"9f14199f0784baad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/commentsCommands.js\":\"58c9d1b27f8cd537\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/dataExtension.js\":\"c8041694dcdb6b1b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/dataModelGuide.js\":\"aed2b023da285e86\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c838d6c9a45744b8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/describeRuntime.js\":\"800efb0fe26a26f2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/extensionLint.js\":\"7dd3565b8ba193a2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/grainAudit.js\":\"77dc75d289521489\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/healthCommand.js\":\"40c23581f2611dff\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/index.js\":\"04f5ec3e73273c03\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/presetIdentity.js\":\"1b9718ea3e093f6c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"579138b72b3d5073\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/readMedia.js\":\"32b7c00b400bc42d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/schema.js\":\"9b0bb8944867f59b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/serialization.js\":\"46719fb0de13e4b8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/targets.js\":\"dada84b78e549b43\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/tokens.js\":\"7d00b9d565ff8493\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/watchEvents.js\":\"ee06013c25f5b942\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/workspaceGuard.js\":\"1b43bb0bf8a67441\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/writeCommands.js\":\"f8be5da0604711e3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/AliasCollisionToast.js\":\"dedeeb489838ed21\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/DuplicateNameBanner.js\":\"62e1bd3e0b2d73cc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/collisionMerge.js\":\"407df2a96293482a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/dataExtension.js\":\"e51427b02b440153\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/index.js\":\"45e2e00939109e77\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/mergeCollisionAction.js\":\"8fc369baf244bc9f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/pageStyling.js\":\"cfeace2f09b13747\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/rejectionToast.js\":\"0215b41b318771ce\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/syncProcessor.js\":\"8bde156eb240bb5b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/actions.js\":\"5a7be524bc812b1d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/addComment.js\":\"9c0592fe434733bc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/anchor.js\":\"eeedd0f721448a55\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/anchorState.js\":\"224042497b3f1339\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/commentLinks.js\":\"f3980b1f9815336a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/confirmThreadDeletion.js\":\"22ed348bd4c4d207\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/container.js\":\"7e63dedf7a068a60\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/dataExtension.js\":\"9fc5eb5a70acc594\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/deleteComment.js\":\"f46df4ab5cc837d0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/highlights.js\":\"cff1ace8fcd36ca8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/index.js\":\"91fd61d9ec82c51b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/linkedCommentsPill.js\":\"c301c9451c55dd27\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/margin.js\":\"7c85e3269a83f6cc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/marginAnchorLinks.js\":\"f3e343c9ed2cc07a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/marginSchema.js\":\"4bf0265b8ee25b50\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/newComment.js\":\"0aef9cb842b20b5a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/ownThreadPicker.js\":\"ccc9eaca28416bb9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/placement.js\":\"36152674a54aaf90\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/queries.js\":\"6226108814770959\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/quotePosition.js\":\"dc1758468ccaeb3e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/quotedIn.js\":\"66ffc75a2879d826\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/quotedRange.js\":\"a04d477a558c6ce0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/rangeRefs.js\":\"4af74f80c2a98d9a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/readHighlights.js\":\"cbc771f568f01813\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/readSelection.js\":\"2b329d02e989d459\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/readSelectionUi.js\":\"60b9e4a8b862ff15\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/reanchor.js\":\"80021ea8660a8f41\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/schema.js\":\"068a4df16cc179df\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/scope.js\":\"d6a839a6a07d7c84\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/scopeThreads.js\":\"bfdd0c080a4755aa\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/splitRetarget.js\":\"de62270a043e715f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/suggestionCard.js\":\"e4fbd59a4210494c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/suggestions.js\":\"3bacb0384efb2245\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/summaries.js\":\"5418c21f2c1dd91e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/summaryBatch.js\":\"793b487f3b8d80b1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/surface.js\":\"0bb6421f600a8bbb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/threadNavigation.js\":\"62d51d11b29a193b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/threads.js\":\"59991dba3db94794\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/ui.js\":\"2b2c0d0bcd353146\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/uiStore.js\":\"41c20c7ac7b0ef3d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-intents/appIntents.js\":\"8c5a51a1af405d75\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-intents/index.js\":\"c971d629cdcd2d12\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-update-prompt/index.js\":\"9a6ecfbc505cd60a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-update-prompt/status.js\":\"25edee63f8424d75\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"61626a7fb1151899\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/MediaBlockRenderer.js\":\"fa9b3c8ecc9b3ac3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/MediaDownLaneReplicator.js\":\"bce23ea55b8708e3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/MediaUploadReconciler.js\":\"3beb0f7eea70953d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/assetDownLane.js\":\"450138e3238f03a1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/assetResolver.js\":\"84b562df71be5200\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/assetUpload.js\":\"46f7d05f00d60b53\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/attachmentCleanerIO.js\":\"e306b6ab84ff0706\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/supabaseAuditIO.js\":\"c518725b0d313185\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/blobStore.js\":\"8325cb5e4870953d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/browserMedia.js\":\"8419265c2ea8f333\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/byteStore.js\":\"21a75645c75d3a8e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/cleanerIO.js\":\"e011be0f6d79e58f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/cleanupAttachments.js\":\"379d27b5b5a507c3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/dataExtension.js\":\"814fc82fd4cb0b58\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/downLane.js\":\"79e69a9102ff01b9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/index.js\":\"1888dae8a55555a5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/insertImageContribution.js\":\"5d9bd2751b0f2afc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/laneArming.js\":\"d9d42b9e537afe00\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/laneLock.js\":\"f2420592e4af957b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaBlock.js\":\"2c95d297c47c179c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaCapture.js\":\"6fda93a3ab613a7e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaLanes.js\":\"2db76c3d76eac201\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaViewers.js\":\"f1cc1e8c8e95d9ba\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaViewersFacet.js\":\"1d6175f9028011ce\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/pasteCapture.js\":\"4c0d80496724aeac\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/resolver.js\":\"647c7f08050c8b72\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/retryUploadsAction.js\":\"eb98cc55e2c511cf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/storagePaths.js\":\"0dce6101650ec149\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadDrain.js\":\"50cc30dc692f4572\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadLaneStatus.js\":\"8080f9d81738394a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadReconcile.js\":\"ef27fd6f1691ab45\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadRecovery.js\":\"8326b7bc271bd810\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadStore.js\":\"ace09954297f08cb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/useAssetObjectUrl.js\":\"dc7d6da3c2227f2f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"df0b35f0223cf2a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/BacklinksViewSection.js\":\"49aab92ed7985627\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/facet.js\":\"36a71e9bd2a104c5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/index.js\":\"67f7d259195b2d3b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/prop.js\":\"613428cab3d67ee2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/BacklinkFilters.js\":\"1deb6b3fb6a55992\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"ef7d9b0faeff7778\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/BlockEntry.js\":\"8e2e81d258c7e55c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/LinkedReferences.js\":\"6278dbc7ddc549f1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"041741b48f44d653\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/dailyNoteDefaults.js\":\"52c0933d30aee635\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/dataExtension.js\":\"a807b6ae7e97a694\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/edgeExclusions.js\":\"ba4fc6603315e511\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/filterProperty.js\":\"8693fbf804f86f3f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/index.js\":\"d64a808b76451c1d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"ec86640605d602ec\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/applies.js\":\"dd48e28543e55872\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/countQuery.js\":\"9979686c06a30038\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/expansionStore.js\":\"73489cb3328520ca\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/index.js\":\"c3cb14178e69cf19\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ff3de17d31ae4321\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/presentationInvalidation.js\":\"205d1dfd092e4a64\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/propertyEditorOverride.js\":\"546b2d7177cf2319\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/propertyFilter.js\":\"526cd19bbc049117\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/query.js\":\"7c7d82a8d18d15a7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/resolveFilter.js\":\"f1b9154162a934ec\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/sourceBatch.js\":\"691d03e9ec3beef8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/sources.js\":\"157b18db724f08cf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/useBacklinks.js\":\"a16fc733403585f0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"84213a8c39b057b7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/BirthdayCelebration.js\":\"701875a4c85acbf3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/BirthdayOverlay.js\":\"58956c5adcf09784\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/gate.js\":\"6a8ed8a807b86a40\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/index.js\":\"e546801c519381d5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/wolfTheme.js\":\"75169116c807260b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/BlockDragLayer.js\":\"6f96df874c10a99b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/dragController.js\":\"f93cd5ced4302bcf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/dropTarget.js\":\"e04e333ee3b52608\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/index.js\":\"c4e31255768f0fc6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/projection.js\":\"712f9e8fffc7faa6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-info/BlockMetaCard.js\":\"ef67dfccb0aca776\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-info/index.js\":\"d6504f5546132367\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/AddTagDialog.js\":\"99e7eda95bf2a1e7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"c18caae9dbc22a2d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/TagNameIssueHint.js\":\"dddf65148a779105\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/addTagAction.js\":\"766252fbfced62fa\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/appendTag.js\":\"6c7650fc5965eb79\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/config.js\":\"2be1b121615b5d4b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/dataExtension.js\":\"4f9c76911cfc9a80\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/index.js\":\"04a8884120dc7ab1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/propertyEditorOverride.js\":\"74305fb57416d9ac\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d8d8559eba5350c6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"07ef6a89ee7a6db6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/Breadcrumbs.js\":\"97e0d40ae1bd10bc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"1abd22c62e9d2270\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"b023da6020664112\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/index.js\":\"6108d076276ee722\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"50571cca1743af7a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/CharacterCountItem.js\":\"459609da7bb7bf9a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/ProfilePropertyEditor.js\":\"00e51a2624248feb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/actions.js\":\"7fe69b972dc334d8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/blockType.js\":\"b8f16d4d2642b116\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/charCount.js\":\"39a5e5e1f36390c8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/dataExtension.js\":\"4cca4b3c2823c692\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/index.js\":\"f5eaebdb439336ad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/profiles.js\":\"c14b9147dcb868ea\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/properties.js\":\"798ca4fce76a9442\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/subtree.js\":\"1e93ab672968c8c8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/textCounts.js\":\"ea4c484665144856\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/colemak-keybindings/index.js\":\"3165083dd26b9efe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/CommandPalette.js\":\"c0a6996d844b76d9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/HeaderItem.js\":\"b4776fed1b95d6f4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/context.js\":\"85562d69ac629c23\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/index.js\":\"ab6dc12020eab65b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/selection.js\":\"182fab2b6a7ed2e6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/toggleStore.js\":\"56951cc43091a007\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/useCommandPaletteActions.js\":\"2e8a1985199b7147\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/ContributorBadges.js\":\"9994c97595e50da7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/ProfilePicture.js\":\"2277fbd524684a04\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/author.js\":\"f52b8edd4a753eb6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/codeMirrorExtensions.js\":\"52ae2be034816942\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/dataExtension.js\":\"66573797225d0ef3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/index.js\":\"97c4aacf7c967a7c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/mentionAutocomplete.js\":\"af910b940f31d9ed\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/processor.js\":\"407776b38e262e6a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/profiles.js\":\"b30539ecb87129ed\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/queries.js\":\"325ab1c5f07f2135\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/schema.js\":\"e4b890043b2cbdb4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/useCommentAuthor.js\":\"ea615ab82687206b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"333f29af425e8898\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/followOrigin.js\":\"3d0b145b2d18665b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/index.js\":\"090e3025b047bf2f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1515d2cfde9fc29e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"75f8ae2321d74e41\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/CalendarGrid.js\":\"d4864f207d82af44\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DailyNotePicker.js\":\"1db5502ea279cdcb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a5967879eb661150\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DateNavDecorator.js\":\"350e63c28443004e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DateScrubOverlay.js\":\"7a8adfe92422e2fd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DayPropertyControl.js\":\"acaf897f48bb697f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DayValueReferenceControl.js\":\"7b37e620dd8c2c1f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/HeaderItem.js\":\"285f1421497b921c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/ReschedulePicker.js\":\"07c34746fa9b4f07\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/SpreadDatesDialog.js\":\"92f38558a822acb7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/actions.js\":\"513420c5d49bd4e0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/blockDateAdapter.js\":\"3d5c27fc4368179c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/calendar.js\":\"cab62a95375e8ba3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dailyNotes.js\":\"c1f21454cac8a041\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dataExtension.js\":\"cd5c8f8a1a50e19e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dateScrubActions.js\":\"0e3fa9ccd8588caf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dateScrubGesture.js\":\"b2276823f0c97bc3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dateScrubGestureActions.js\":\"44b09993ac04a04b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dateScrubRecognizer.js\":\"b6d4709b51f8856a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dayProperty.js\":\"f78390e87be93d95\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"e3af021d486c3084\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/deletionGuard.js\":\"bba5ef544fda7636\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dueQuery.js\":\"f9b9355b3a3cd874\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/index.js\":\"5555b0f955b5a7a7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/landing.js\":\"53da580676c44a25\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/localSchema.js\":\"7299f5078f217b8a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/referenceDateAdapter.js\":\"0cf8e4c3643032d1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/rescheduleAction.js\":\"93335435361af089\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/schema.js\":\"04bfc6de18e34929\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/spreadBlockDates.js\":\"849a274ded2437d9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/spreadDatesAction.js\":\"41d988628ac0a22a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/today.js\":\"2a2f932c03f03757\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a14acc2dbb78c97b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"8dc5dcf4816e91c6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/audit.js\":\"9ddffa93a5e183a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/auditAction.js\":\"45f44c71aa5c4202\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/auditRanges.js\":\"b14336e996eb3c42\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/diagnosticsSource.js\":\"d4fbe1b615fe6d30\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/divergenceScan.js\":\"0460e9446422d2a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/index.js\":\"e3afee1e21a9dfa0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/propertyChildrenChecks.js\":\"6d1cf3daa7658084\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/referencesMirror.js\":\"64bd549c0e88b032\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/rowJson.js\":\"a49f09d32d27f4df\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/schedule.js\":\"89f95121f6eaf260\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/store.js\":\"fbc6e91482a23271\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-maintenance/action.js\":\"5ac98db6be707693\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-maintenance/index.js\":\"43123f985a36a8ea\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-maintenance/plugin.js\":\"99994d57172f88cf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7d3e53aa92d20bab\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/actions.js\":\"98da1bffd3aa76ae\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/changeMarker.js\":\"1ba95602584949d6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/diagnostics.js\":\"f03efcc63fa3befc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/fileSystemAccess.js\":\"f10fa2535af3d839\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/filenames.js\":\"97cc4182d43c9952\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/index.js\":\"365ef15c748e787a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/mirror.js\":\"5823324bc48e590d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/runLock.js\":\"167f3cd73a66ba2a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/runtimeHealth.js\":\"e873bde725cdecc1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/schedule.js\":\"6887750286067f11\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/store.js\":\"0e924b0eb7a47254\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/default-themes/index.js\":\"a93cdd673eabb28e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/default-themes/themes.js\":\"06938a717b9d1f67\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/diagnostics/facet.js\":\"45d0acfdc6c3cea9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/diagnostics/useDiagnostics.js\":\"07175f789320f930\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extension-prompts/dismissals.js\":\"cbcd2ecc754408e5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extension-prompts/index.js\":\"fd7c085553d8c340\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extension-prompts/status.js\":\"0213a3b038631c49\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extension-prompts/store.js\":\"a65a7f9e31be7916\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"ed8218e1958b0fe6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/ExtensionsSettings.js\":\"bb9e5b22e5e10443\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/actions.js\":\"58d7341060fa5470\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/config.js\":\"be26d1151b044497\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/dataExtension.js\":\"e3635bfd198fbbb0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/effect.js\":\"fa7166882fb91667\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/index.js\":\"e86811d9cf172e96\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/propertyEditorOverride.js\":\"94ce7e06e45f2bf5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/useToggleTree.js\":\"d74876cc07867e55\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/ExtractTypeDialog.js\":\"c9c2be6fcb6e1da7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"922f33a65318eb81\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/PropertyShapePicker.js\":\"369956cb84070054\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/action.js\":\"74d33d67bc1370c1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/index.js\":\"c1798c5ad182ab53\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/FindReplaceDialog.js\":\"9e651b0f1812c64e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/HeaderItem.js\":\"48864e32d90e7973\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/dataExtension.js\":\"8c3d3b5d37af3c7d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/index.js\":\"9276975754e43d4b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/search.js\":\"8249f3b33f7f9dd5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/toggleStore.js\":\"02e393c8d2067586\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/LocationPropertyEditor.js\":\"97c6294c878003ed\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/MapView.js\":\"ebda0a1ad407732a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/blockTypes.js\":\"2c5f696b3e6cb487\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/codeMirrorExtensions.js\":\"d226560456f28a66\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/createOrFindPlace.js\":\"9bb117d105ab04b8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/currentLocation.js\":\"5bee39a3c45f0e79\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/dataExtension.js\":\"53e04620eef0fe82\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/geoContentDecorator.js\":\"c1d59c185db012b6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/googlePlacesClient.js\":\"fafea0709c19501b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/index.js\":\"4c3504fc81dfc464\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/locationsPage.js\":\"7ed2cae06e832984\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/mapViewport.js\":\"fd5bc92e158e574a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/pickCurrentLocation.js\":\"8d1a04eeec76f88e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/placeAutocomplete.js\":\"f0d64915fb49035a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/placeNameCollision.js\":\"2ac4b0f274edbe87\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/properties.js\":\"541e48c19759d07a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/propertyEditorOverrides.js\":\"1e3e8976ee90c41c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/query.js\":\"b90848460e48a1f8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/usePlaceSearch.js\":\"98cce2271b565a68\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"327d01c87fa08c6a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"91bdffde7223b92e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"cd73d2e1e885af3d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/config.js\":\"e3d4b79f443862f8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/dataExtension.js\":\"6714f8349c92ebdd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/facet.js\":\"3fc8b1cffc1f3626\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/grouping.js\":\"7a525d40bfef77d9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/index.js\":\"b319e5c078356024\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"557bf7480a143893\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/query.js\":\"1fbe9a7092357266\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/resolveConfig.js\":\"68cd3cf3130d94b9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"58dc84817ce8b84c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"9cd7affa4c0acbb4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/HtmlDocumentContent.js\":\"f5c054fad08156ff\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/HtmlFrame.js\":\"fe4f4293167a0bc1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/actions.js\":\"fbf848134b70a7fb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/blockType.js\":\"dd1eb8119d71273d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/confirmRunScripts.js\":\"02dae1f4b354ac89\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/dataExtension.js\":\"b0e80c1a24d8f107\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/frameAnnotations.js\":\"f9d7edd183973926\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/frameDocument.js\":\"ed8857841ed819a8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/frameTheme.js\":\"61c8ed1e8a940618\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/index.js\":\"1929e88caa33b082\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/scriptConsent.js\":\"1a2f6618796e0f48\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/sourceMap.js\":\"1b3af75953f7d197\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/useDocumentScripts.js\":\"32a155ae8f55fca1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/index.js\":\"b4b76df45f5c7c50\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/record.js\":\"3ee5fc769a62d2f2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/recordStore.js\":\"b41dc5e1d86acd44\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/responsiveness.js\":\"8537c827306825b8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/schedule.js\":\"560e9306fff8bf39\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/sessionContext.js\":\"2b0c72ba87975c0c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"211e1b8dbb96a006\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"923cf1825ab47337\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/actions.js\":\"e7a252045e1dd42f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/config.js\":\"a31e2c9b83205c71\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/dataExtension.js\":\"9d238806959049a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/effect.js\":\"b1e19bf91359fb82\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/index.js\":\"ca614ef20b35cb39\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/keyCapture.js\":\"b5e319bed649390a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/overrideStore.js\":\"3b26020560331905\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"fb163ebdae5317cd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/HeaderItem.js\":\"0ba35b94f386ae7d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/LeftSidebar.js\":\"2c842236a7fd4c45\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/actions.js\":\"7f704a7e4d6b8f2a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/facet.js\":\"2e9d65a4ab422ec7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/index.js\":\"70004560c41e6f2d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/shortcuts.js\":\"c8e313a9ef97df6c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/toggleStore.js\":\"3f42b41f9a0772da\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/merge-blocks/MergePicker.js\":\"4845f15eae910f4f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/merge-blocks/index.js\":\"9691e2b09f026342\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/merge-blocks/mergeAction.js\":\"6bf237a0e0b27265\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/merge-blocks/strategy.js\":\"5e115b0264083517\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/Button.js\":\"b902a6b37b5b8d39\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"050e870dcd6b8d5d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/defaultItems.js\":\"4711c5738c615850\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/facet.js\":\"da2c89856e4c28ab\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/index.js\":\"2e52f01de57ce607\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"3b970d47944e1b80\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/actions.js\":\"459467da69d103cb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"2c93d284639e6c47\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/facet.js\":\"150edc76289674dd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/index.js\":\"f2dc0bdb00864018\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/MoveDestinationPicker.js\":\"0d2f0646bf532108\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/blockSubtreeMembership.js\":\"b36163cfd985d042\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/contextMenuItem.js\":\"8bdd89f4b455ff4b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/index.js\":\"39768a3946790486\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/moveAction.js\":\"6e363fbd3c0c9fe7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/moveBlocks.js\":\"2541fe13c9f4285c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/selectionAfterMove.js\":\"2ab71a01e2372ccf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/TutorialBanner.js\":\"110e05b10a836f5d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/action.js\":\"049fccd4671ce156\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/bannerDismissal.js\":\"13055623f7d8a1dc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/documents/cheatSheet.js\":\"d95244e602877d0e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/index.js\":\"b32e1854ace98775\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/keys.js\":\"0b861684b878660e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/landing.js\":\"3ce4560db0b01dd8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/outline.js\":\"639492c756c365e9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/seed.js\":\"1357a40cb0ac280e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/PerfTrendDialog.js\":\"576156c55eebce09\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/analyze.js\":\"0557a8fd5a4524a8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/diagnosticsSource.js\":\"62e3a429b5502508\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/index.js\":\"ddb5818c0e263933\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/load.js\":\"fe1bc9a9d43259ac\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/monitorRun.js\":\"4a5750f11f74cb04\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/schedule.js\":\"c51d02f29469d5b8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/series.js\":\"b97632fbe7343a5b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/store.js\":\"102998c3dbdcfdab\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/trendAction.js\":\"cd8aee863e5ec882\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/verdict.js\":\"5ba734adc893da6f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/plain-outliner/clickToEditAction.js\":\"89aa92a7706ce827\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/plain-outliner/index.js\":\"09b43ca4fbd68278\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/plain-outliner/interactions.js\":\"a62fa4470f1c5f1d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"52d995011e1435fe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/MigrationGate.js\":\"e45b09373759e1b4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/MigrationGateDialog.js\":\"23117026f0b0885d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/action.js\":\"4316a211fc8a9b29\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/index.js\":\"b36f8aeb63fc6eec\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/localRunMessage.js\":\"a164f4abced946dc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/plugin.js\":\"aaf07bb5cad22bcf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/progressReport.js\":\"38d3c519174e217a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/sweepProgress.js\":\"be6de55110fdd180\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/FieldRowRenderer.js\":\"e16d9e80c62136ea\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/ValueRowRenderer.js\":\"87f912e057f6de7e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/actions.js\":\"2a2bc58424602dfb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/autocomplete.js\":\"00c56ac84df383a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/fieldRow.js\":\"6b5034a453870388\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/index.js\":\"d0a2b12451147985\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/referenceWarning.js\":\"a28c4c65722e0662\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/valueAutocomplete.js\":\"cf7496cd7f97e182\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/valueSchema.js\":\"43301d86d1b95f6c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/HeaderItem.js\":\"934122dc99d37d8e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/QuickFind.js\":\"d49912d24ba7e83b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/index.js\":\"fc7f8b7ea336f90a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/recents.js\":\"c0e159f04042a3a0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/resultItems.js\":\"3f2b2aa59ef018b5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/selection.js\":\"cb9bbdde43999ee3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/toggleStore.js\":\"1ba675959f72c51f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/HeaderItem.js\":\"0dfb74d1340dade3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/RecentsPageBlockRenderer.js\":\"da16930efafadd19\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/grouping.js\":\"ef4c36a0d22f78de\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/index.js\":\"e4b83293f88cf3a9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/target.js\":\"65209e45d1b8d599\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/codeMirrorExtensions.js\":\"3448b028ebe6ac54\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/contentPrefill.js\":\"837dad8c7c421c1d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/dataExtension.js\":\"37bab57a1c2d411a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/index.js\":\"9052d056bffea0d3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"1b20dfa943751c52\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/invalidation.js\":\"47c0bc71c7e0909d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/localSchema.js\":\"7485ba0642b7c699\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/blockrefs/index.js\":\"6b28a3773b0e67eb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"a462120c739f300f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/index.js\":\"9c437b53f63dc429\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/referenceNode.js\":\"2bf1b240fd948e83\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/remark-reference-occurrences.js\":\"1cd0b154c47c69e1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"12400114ce585c8c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/wikilinks/index.js\":\"85af907faa0555ef\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"eb5b0a4bc01e227c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"6ae02aade41b16cb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/mergeRetargetProcessor.js\":\"7164fba857350f3e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/parseFence.js\":\"87012f8839e2b88c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/referenceParser.js\":\"ae469ca0090b5967\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/referenceProjection.js\":\"8625aa41ee02f02a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/referencesProcessor.js\":\"edeeb4ad8af731d7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/renameProcessor.js\":\"07f6e8ae62bda986\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/spanReplacement.js\":\"ca4c54af4d0cc774\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/rich-paste/htmlToOutline.js\":\"7634e744754993ef\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/rich-paste/index.js\":\"1665eb22025ae26e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/rich-paste/normalizeClipboardDom.js\":\"efd64dccce08ebc0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/rich-paste/pasteDecision.js\":\"2ad8d687471c9c22\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/action.js\":\"c97b982721e76f53\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/blockIds.js\":\"054ad42bb5b299ea\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/content.js\":\"29fce3b75869d7ac\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/effect.js\":\"adb92d8a1ab08f27\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/ids.js\":\"9334e5458751265f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/import.js\":\"87e6cb219e8a71b8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/index.js\":\"372bbf35ed9507a5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/plan.js\":\"f618d22d31dbab9d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/plugin.js\":\"4075b5764714b5a3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/promotion.js\":\"f97c092aa6dec71f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/properties.js\":\"a9ce9821b9ecd6ef\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/references.js\":\"29151915a786a311\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/report.js\":\"d985394b1153a597\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/roamMemo.js\":\"1ba6c9a5c5e7bc53\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/runtime.js\":\"775e7183dc335cbb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/schemaReconciliation.js\":\"708df2fe30578111\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/srsMarkers.js\":\"6a5e0cb94db0add6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/todo.js\":\"33e319adc96df413\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/typeCandidates.js\":\"737a28de3a299788\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/types.js\":\"1ab0f1d247845ed0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/search-health/index.js\":\"afbeeeba7b9bd180\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/search-health/store.js\":\"a2361088ad54c163\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/HeaderItem.js\":\"9d4a244c75e6568a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f59077a7a1df46ec\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/index.js\":\"08cc37cb0f49116f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/model.js\":\"0548d9d0c25c2d4b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/toggleStore.js\":\"78e74486898aec68\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/useKeyInspector.js\":\"ec33fcdd2665ba53\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d874df84da262f4d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/ShellDecorator.js\":\"0107712917770428\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/actions.js\":\"3eabefcba07d245c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e60d7abdd1c03300\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/index.js\":\"921c34ae13545683\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/shell.js\":\"9b4ed3631bea553c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/surface.js\":\"21e6d10af23413a9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/walker.js\":\"b4a6a2cf8fd4d308\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f6e5f04d43d0f6db\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/dataExtension.js\":\"d161b2ddfb930e05\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/index.js\":\"8b007dc34131aa0e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/indicator.js\":\"64ed0432a044ba6c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/moveSrsState.js\":\"8232ea8b96ea0a63\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"ff44abf41c697be4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/scheduler.js\":\"a707be2fe41e85d2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/schema.js\":\"49d9cdf49f3493b5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"6e6702dd93f05a3e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/srsClipboard.js\":\"7bc2248887101ace\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"779fd89eb51d7fdc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/DailyNoteReviewHint.js\":\"363f05da19219029\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/DeckPicker.js\":\"5933f565490960c5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/ReviewControls.js\":\"ca23a2945f34e2f0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/ReviewDeckRenderer.js\":\"abf4515c65c6b8ab\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/ReviewSession.js\":\"e804b87ff29638ba\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/actions.js\":\"0aee03854159d95c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/archive.js\":\"60513453d1501634\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/dataExtension.js\":\"403d6ae92d396fe5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/deck.js\":\"34c5bc0d087fab02\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/dueQuery.js\":\"f652eb144f38560d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/gradeDecision.js\":\"244a1963cf6f80a6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/index.js\":\"d6c2333795fab0f1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/keyHints.js\":\"77b1f1330fa0fee0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/reviewCardLayout.js\":\"0fc296ba81091d17\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/reviewProgress.js\":\"b5908bef322f7160\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/schema.js\":\"84d4f5b3ccbeedb3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/useDueCards.js\":\"20fd26845e14461e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/startup-metrics/index.js\":\"a1a9e5f8823e5ed2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/startup-metrics/record.js\":\"dd90f1486981e3d3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/storage-persistence/index.js\":\"5172c88360c532ee\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/storage-persistence/persistenceStatus.js\":\"5f36aacf72616766\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/storage-persistence/requestAction.js\":\"7d1edc85039c93b2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/supertags/TypeChipsDecorator.js\":\"5718bef94553fe4a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/supertags/codeMirrorExtensions.js\":\"6c396d4cee6e7935\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/supertags/index.js\":\"be04196610547715\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/supertags/typeAutocomplete.js\":\"5d6dd5dfd0761bc2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"10d42b807e5ab353\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/actions.js\":\"f446e26f72347887\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/anchor.js\":\"d53265784b1a496b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/events.js\":\"b17a8967bc0daac3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/gestureActions.js\":\"0cff66e165d9669a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/index.js\":\"8bebaf01358eb027\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"423312164e0f1ecc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/sync-metrics/collect.js\":\"5f0173860b420649\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/sync-metrics/index.js\":\"d6efa3a4027c7973\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/sync-metrics/record.js\":\"8975efd2950030b8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/RejectionDialog.js\":\"28077eb2c5e54c00\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/SystemStatusHeaderItem.js\":\"ae276a3c82ab7429\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/index.js\":\"8f42211ed6122db6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/model.js\":\"8bd02f8b6b4849de\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/queueCounts.js\":\"08d1f729a7c91f92\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/rejectedHelpers.js\":\"dae2c8042ae21c6a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/rematerializeAction.js\":\"0e885428a5ecd850\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/useHysteresis.js\":\"84b1b109f1bb23bb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/ColumnHeaders.js\":\"73771d6b63df056c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/QueryUi.js\":\"c9feb56cb91b4ffe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/TableLayout.js\":\"b013a517423f9e86\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/actions.js\":\"09751970d502ecf8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/cellEdits.js\":\"80d220cc1d553b0f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/childrenViews.js\":\"9db2f06263847e8e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/columns.js\":\"f6901999664f5fd2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/controller.js\":\"8ffc9c0c39e1877c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/convert.js\":\"d20efc9aeef86fe1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/dataExtension.js\":\"4750cd784ba09f00\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/index.js\":\"52431928955c00ae\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/keys.js\":\"2734da7282a72538\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/model.js\":\"ba4989868cf5c5c6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/QueryText.js\":\"c58bd900ddd95ef8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/backfill.js\":\"fc98f90d1b294629\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/completion.js\":\"8999e1fe55e3d118\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/format.js\":\"e93459d21a60b92b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/parse.js\":\"962901a6489588ee\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/queryValue.js\":\"e9fe1c67ebdef81c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/registrations.js\":\"58d05458b0d831a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/source.js\":\"a89819a4ff8fa85e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/registry.js\":\"fe87b3a0d6e239e3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/rowGutter.js\":\"a199ff8732e25407\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/rowVerbs.js\":\"e2ccec4f377d6392\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/schema.js\":\"30d84f813468271a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/sort.js\":\"4fe059f6fd400841\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/theme-toggle/effect.js\":\"94a8b2a099d2cdc9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/theme-toggle/index.js\":\"a59bad89a0b1c284\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/theme-toggle/theme.js\":\"27627ebc393480a1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/todo/actions.js\":\"1e68fa4cd4b13a78\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/todo/dataExtension.js\":\"cfa5dce7137fbfaf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/todo/index.js\":\"e4f92a8e574b01f3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/todo/schema.js\":\"95bf6ecb172d0c18\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/TouchSelectionLayer.js\":\"1f12804658600d0e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/actions.js\":\"1f0528e9c73fd210\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/defaultItems.js\":\"66ec92b2ccefd95a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/facet.js\":\"a1cf188362e25af5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/holdRecognizer.js\":\"7f1e188987c0dd5c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/index.js\":\"77a72b1023384838\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/update-indicator/UpdateIndicator.js\":\"86a5699d4cd9211c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/update-indicator/index.js\":\"5e9f5355cb2a95ad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/update-indicator/loadTimes.js\":\"c7a2046b2a445889\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/VideoNotesRenderer.js\":\"e02523105d660190\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/VideoPlayerRenderer.js\":\"a25b8a7e0b3c265d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/VideoTimeStamp.js\":\"796c9878b614a937\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/actions.js\":\"1162c0eb8f341f0a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/index.js\":\"7630f708b546b14f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/markdown.js\":\"14b7d1edba1ed0b7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/notes.js\":\"182e87431c1ceaff\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/registry.js\":\"5325b7e7d9d1af18\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/remark-timestamps.js\":\"91bf0d46b144a846\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/view.js\":\"2e761db8e0b4b318\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-link-hints/LinkHints.js\":\"3c55213931228532\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-link-hints/index.js\":\"44f2c1f29d48b853\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-link-hints/model.js\":\"2ee6f4038b2b140d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-link-hints/settings.js\":\"be786047f558eee1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-normal-mode/actions.js\":\"2f7e1285d51243a2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-normal-mode/index.js\":\"45b6e55dd59b4831\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-normal-mode/interactions.js\":\"0fe9733cfb672ae1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/workspace-header/index.js\":\"f03bfaf02716a9f1\",\"/knowledge-medium/pr-preview/pr-724/src/registerServiceWorker.js\":\"01e3fabc7d9b9342\",\"/knowledge-medium/pr-preview/pr-724/src/requestPersistentStorage.js\":\"cbcf0ee40637e885\",\"/knowledge-medium/pr-preview/pr-724/src/services/authRequestDeadline.js\":\"b7eb5d812f66b202\",\"/knowledge-medium/pr-preview/pr-724/src/services/authStorage.js\":\"726246f6ae28c43f\",\"/knowledge-medium/pr-preview/pr-724/src/services/powersync.js\":\"f7edc17644835d12\",\"/knowledge-medium/pr-preview/pr-724/src/services/supabase.js\":\"eb55a63bb7d50086\",\"/knowledge-medium/pr-preview/pr-724/src/services/uploadErrorClassifier.js\":\"f79fdab5a15181b3\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/ActiveContexts.js\":\"6e2236fbcae3dc42\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/HotkeyReconciler.js\":\"2b1dcff04920bfa0\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/WipeLocalDataDialog.js\":\"cfc7768564cc138e\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/actionDispatch.js\":\"39402e445cb45dec\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/actionKeyHints.js\":\"266ca6e18e93d6b5\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/actionRefItems.js\":\"1eb82ab003995051\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/applyKeybindingOverrides.js\":\"8d4241a53abf51f2\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/blockActions.js\":\"ee38215495ce7b80\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/blockMergeGesture.js\":\"9826ec83cae28735\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/canonicalizeChord.js\":\"cae611b9ea60d8ae\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/defaultContexts.js\":\"f08b1da8a0357b6c\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/defaultShortcuts.js\":\"1bbca3bf806e8585\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/effectiveActions.js\":\"b64adc23c4c75403\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/formatChord.js\":\"74f99497ddecb075\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/gestureAction.js\":\"4ef6641f7a12b031\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/gestureBinding.js\":\"c696aee7a84a2225\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/holdRegistry.js\":\"02ff777d7dbfb20e\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/keybindingConflicts.js\":\"18040e4c3baee9dd\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/keybindingOverrides.js\":\"3b3ed7164683bf04\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/pointerAction.js\":\"1974fde50f5e275e\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/resolve.js\":\"76eaac7b450a7836\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/runAction.js\":\"5432035b94275cd0\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/sequenceMatcher.js\":\"b5d416c1f2fc471c\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/types.js\":\"e8d3c9c13a676269\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/useActionContext.js\":\"5060bae975f6073d\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/useActionDiscovery.js\":\"5d649fba4318f0f1\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/utils.js\":\"9c2a9a925f459dbc\",\"/knowledge-medium/pr-preview/pr-724/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-724/src/sw/bootStore.js\":\"1fb6bc6e15f4080a\",\"/knowledge-medium/pr-preview/pr-724/src/sw/previewDatabases.js\":\"be92c335daa2c9fc\",\"/knowledge-medium/pr-preview/pr-724/src/sync/byteTransform.js\":\"f171263b650d24ba\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/attachmentCleaner.js\":\"83f23c29e463544c\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/attachmentParts.js\":\"1a5764db4a44dbc2\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/bundleParts.js\":\"87aa6a164b8f9fc4\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/bundleRecord.js\":\"783927395d06e350\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/manifest.js\":\"b30fb6311ca60f25\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/takeBundle.js\":\"9c1580685459175a\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/verifyBundle.js\":\"1dcc24f15775debe\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/cleaningStage.js\":\"e7291506c43773b7\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/conversionKey.js\":\"e9691e3ae5984a69\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/conversionServer.js\":\"d9d690669b56ae89\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/flip.js\":\"cc770ee9d003a7da\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/flipAttempts.js\":\"98b3e8571e065d59\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/pages.js\":\"7460a66b062b58a3\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/preflight.js\":\"78a9411d44946d9e\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/reseal.js\":\"d49eb852c497629e\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/runConversion.js\":\"bd5be10ab838abf5\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/runLock.js\":\"052139928aceed3f\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/sealing.js\":\"ceca46327cb4be58\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/sealingStage.js\":\"8457dc8ff79c8b68\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/stage.js\":\"5e032172b7370b41\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/verifyReseal.js\":\"edc06deef24fb861\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/aad.js\":\"353e882f3e95033b\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/aead.js\":\"f718e935f2f6768a\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/base32.js\":\"87607e100bc99800\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/base64url.js\":\"6a7528c7263eb281\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/binaryEnvelope.js\":\"a697e50a38d2a720\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/byteAead.js\":\"9a04b22d6a1cc9d2\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/canary.js\":\"ac64c47a57f1bbfd\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/contentHash.js\":\"f10167e092665c3e\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/contentKey.js\":\"912fa2e8816e9bad\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/derivedIdNamespace.js\":\"21b80212de0106a0\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/envelope.js\":\"c044e609a51e4648\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/hex.js\":\"d621dbf9d57bb4c4\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/sha256Hex.js\":\"43ba9b8c79433957\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/workspaceKey.js\":\"1c41c313bfef1c49\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/conversionState.js\":\"28b5e12b93ecc1ff\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b61f1a7c638fac60\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/flows/pastedKey.js\":\"93c7e176c635f114\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"2329c8409a06126b\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/flows/upgradeWorkspacePin.js\":\"85350867889263da\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/keyStore.js\":\"5a58cc98f350ebf1\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/mintWorkspaceKey.js\":\"088c247838521d27\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/modePin.js\":\"ba3031ac3d3fec63\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/openWorkspaceKeys.js\":\"6ae5bc6b881ec199\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/resolveWorkspaceEntry.js\":\"ade37c9035bebe8d\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/resolver.js\":\"0b0795d5b99a2619\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/workspaceAccess.js\":\"85547434bf1315f7\",\"/knowledge-medium/pr-preview/pr-724/src/sync/transform.js\":\"bcc8b1c4cb906172\",\"/knowledge-medium/pr-preview/pr-724/src/themeBootDefaults.js\":\"706d30bb3ffc77e7\",\"/knowledge-medium/pr-preview/pr-724/src/types.js\":\"b48328f8d795592f\",\"/knowledge-medium/pr-preview/pr-724/src/utils/ClientLocalSettings.js\":\"bdf8c3d3168748b0\",\"/knowledge-medium/pr-preview/pr-724/src/utils/abortableSleep.js\":\"8a8e3080d10907d6\",\"/knowledge-medium/pr-preview/pr-724/src/utils/array.js\":\"c299c3f5d575e5bb\",\"/knowledge-medium/pr-preview/pr-724/src/utils/backlinkAutocomplete.js\":\"e41673ac6dd27e13\",\"/knowledge-medium/pr-preview/pr-724/src/utils/blockCrumbs.js\":\"537149eb43efa6f2\",\"/knowledge-medium/pr-preview/pr-724/src/utils/blockrefAutocomplete.js\":\"8e0d6a188419704a\",\"/knowledge-medium/pr-preview/pr-724/src/utils/cadencedIdleJob.js\":\"e0cca647bd8e6fa3\",\"/knowledge-medium/pr-preview/pr-724/src/utils/callbackSet.js\":\"d66534d813842c17\",\"/knowledge-medium/pr-preview/pr-724/src/utils/clientId.js\":\"4a28a88bdbea93ae\",\"/knowledge-medium/pr-preview/pr-724/src/utils/codemirror.js\":\"3ac2bd1d08b2e98b\",\"/knowledge-medium/pr-preview/pr-724/src/utils/codemirrorCompletion.js\":\"a3377cd475639fa0\",\"/knowledge-medium/pr-preview/pr-724/src/utils/copy.js\":\"8bb65e94b299b8bb\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dailyPage.js\":\"408986f7474b2955\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dbForensics.js\":\"2fee76fcb0f1b350\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dbForensicsHooks.js\":\"2e8714a767e02323\",\"/knowledge-medium/pr-preview/pr-724/src/utils/deleteBlockThroughUi.js\":\"49a2befdaf4802d1\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dialogs.js\":\"6906c3cc996049ca\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dom.js\":\"d3b6c9b7487c3734\",\"/knowledge-medium/pr-preview/pr-724/src/utils/downloadBlob.js\":\"bee9e5e6872cb065\",\"/knowledge-medium/pr-preview/pr-724/src/utils/drawnWalk.js\":\"3c7d7be216ee615c\",\"/knowledge-medium/pr-preview/pr-724/src/utils/exportSqliteDb.js\":\"5772feb4da2330d2\",\"/knowledge-medium/pr-preview/pr-724/src/utils/fileSystemAccess.js\":\"86bf7223175e5412\",\"/knowledge-medium/pr-preview/pr-724/src/utils/flipSlide.js\":\"79fef8c9f651e54a\",\"/knowledge-medium/pr-preview/pr-724/src/utils/fnv1a.js\":\"db7cba152a58252c\",\"/knowledge-medium/pr-preview/pr-724/src/utils/formatBytes.js\":\"154d063dae0f0a46\",\"/knowledge-medium/pr-preview/pr-724/src/utils/fuzzyRank.js\":\"1c81bff064b484c1\",\"/knowledge-medium/pr-preview/pr-724/src/utils/idbKeyedStore.js\":\"a98824ac8fdc76ff\",\"/knowledge-medium/pr-preview/pr-724/src/utils/idleCallbackPolyfill.js\":\"acca1cbfb43a4af0\",\"/knowledge-medium/pr-preview/pr-724/src/utils/keyboardAwareScroll.js\":\"accb96c366d5bdf2\",\"/knowledge-medium/pr-preview/pr-724/src/utils/keyboardViewport.js\":\"23e9194f07233542\",\"/knowledge-medium/pr-preview/pr-724/src/utils/lastWorkspace.js\":\"70faa537b87d9683\",\"/knowledge-medium/pr-preview/pr-724/src/utils/layoutColumns.js\":\"6ffde366a93fe4db\",\"/knowledge-medium/pr-preview/pr-724/src/utils/layoutSessionDom.js\":\"8c7b868e0bddf42a\",\"/knowledge-medium/pr-preview/pr-724/src/utils/layoutSessionId.js\":\"ce9f2ab6174423ca\",\"/knowledge-medium/pr-preview/pr-724/src/utils/linkClickGestures.js\":\"3b52e236f2a746c7\",\"/knowledge-medium/pr-preview/pr-724/src/utils/linkTargetAutocomplete.js\":\"6322bc9cb9f66cc5\",\"/knowledge-medium/pr-preview/pr-724/src/utils/localDbCorruption.js\":\"9b39f38873d962c1\",\"/knowledge-medium/pr-preview/pr-724/src/utils/localDbRecovery.js\":\"abea35c7d297f74c\",\"/knowledge-medium/pr-preview/pr-724/src/utils/markdownParser.js\":\"d14db049465f8504\",\"/knowledge-medium/pr-preview/pr-724/src/utils/memoize.js\":\"9486c5a558aa7087\",\"/knowledge-medium/pr-preview/pr-724/src/utils/nameFieldCommit.js\":\"7ab5d63cdfbf2d7b\",\"/knowledge-medium/pr-preview/pr-724/src/utils/nameList.js\":\"e67f156f5c58dc18\",\"/knowledge-medium/pr-preview/pr-724/src/utils/navigation.js\":\"75c3ff0ec341c8fd\",\"/knowledge-medium/pr-preview/pr-724/src/utils/omnilinerNamespace.js\":\"6c0c5e1b0a05932d\",\"/knowledge-medium/pr-preview/pr-724/src/utils/opfsPageScan.js\":\"b5ad0c19971caa14\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelClearance.js\":\"e985b09ad25b774c\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelHistory.js\":\"69cc65dce5eeee8e\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelLanes.js\":\"c125aa2ffd312e61\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelLayoutProjection.js\":\"e82cf88f06d316c4\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelScrollAnchor.js\":\"2676f138b1493b4a\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelUrlFlags.js\":\"d4dcae3d8695b535\",\"/knowledge-medium/pr-preview/pr-724/src/utils/platform.js\":\"f27ff24ccfaf48af\",\"/knowledge-medium/pr-preview/pr-724/src/utils/pluralize.js\":\"f6b17f548ad7cadc\",\"/knowledge-medium/pr-preview/pr-724/src/utils/propertyCreation.js\":\"749fde46d75bb3fa\",\"/knowledge-medium/pr-preview/pr-724/src/utils/propertyNavigation.js\":\"81fb56f6c5ada308\",\"/knowledge-medium/pr-preview/pr-724/src/utils/propertyValueContext.js\":\"77f2231980c2c79a\",\"/knowledge-medium/pr-preview/pr-724/src/utils/react.js\":\"e2093f2b8337afc5\",\"/knowledge-medium/pr-preview/pr-724/src/utils/relativeDate.js\":\"2e6c42f00e1502d9\",\"/knowledge-medium/pr-preview/pr-724/src/utils/relativeTime.js\":\"58008d18fd5ee4a2\",\"/knowledge-medium/pr-preview/pr-724/src/utils/renderScope.js\":\"5e85d533f43a38d6\",\"/knowledge-medium/pr-preview/pr-724/src/utils/resolvedThenable.js\":\"8610e79b36f04e4c\",\"/knowledge-medium/pr-preview/pr-724/src/utils/routing.js\":\"31b03ac594837858\",\"/knowledge-medium/pr-preview/pr-724/src/utils/safeMode.js\":\"cb85c0e652fc42a0\",\"/knowledge-medium/pr-preview/pr-724/src/utils/scheduleIdle.js\":\"5df59b75a1db7896\",\"/knowledge-medium/pr-preview/pr-724/src/utils/screenWakeLock.js\":\"7b3b80aa47b668c4\",\"/knowledge-medium/pr-preview/pr-724/src/utils/selection.js\":\"fd4143fc5bfcf4f4\",\"/knowledge-medium/pr-preview/pr-724/src/utils/softKeyboardGrab.js\":\"592c0e2e12a33acc\",\"/knowledge-medium/pr-preview/pr-724/src/utils/startupTimeline.js\":\"8f27d02be9295f96\",\"/knowledge-medium/pr-preview/pr-724/src/utils/state.js\":\"a9bdb5b15a80a013\",\"/knowledge-medium/pr-preview/pr-724/src/utils/string.js\":\"24815ba080854446\",\"/knowledge-medium/pr-preview/pr-724/src/utils/surfaceZoom.js\":\"47ec98af4a2dbf61\",\"/knowledge-medium/pr-preview/pr-724/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-724/src/utils/time.js\":\"75709c538cad3f2f\",\"/knowledge-medium/pr-preview/pr-724/src/utils/toast.js\":\"f829e198f66ff4a5\",\"/knowledge-medium/pr-preview/pr-724/src/utils/toggleStore.js\":\"f5ef4efd4de6b042\",\"/knowledge-medium/pr-preview/pr-724/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-724/src/utils/untilStopped.js\":\"84765ceb7c5d3736\",\"/knowledge-medium/pr-preview/pr-724/src/utils/userActivity.js\":\"230a58ce8b10bfad\",\"/knowledge-medium/pr-preview/pr-724/src/utils/viewTransition.js\":\"415c4b3168835b73\",\"/knowledge-medium/pr-preview/pr-724/src/utils/viewport.js\":\"fba7d39dcb008674\",\"/knowledge-medium/pr-preview/pr-724/src/utils/webLock.js\":\"e88e8710f3e7fc32\",\"/knowledge-medium/pr-preview/pr-724/src/utils/workspaceRecovery.js\":\"656df4049dc69798\",\"/knowledge-medium/pr-preview/pr-724/src/utils/workspaceSnapshotStore.js\":\"520d6e1ad1449978\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-compiler-runtime.js\":\"94b783f4efc0eb67\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-client.js\":\"71442c20d908a789\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-server-edge.js\":\"36f3f51e2a8e81dc\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-server.js\":\"242f45dbbe1c4d4a\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-static-edge.js\":\"7af90f1084343dba\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-static.js\":\"ca0e98f6974e0016\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-test-utils.js\":\"61db3d8d6144b347\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom.js\":\"7d001ba8abcb0069\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-jsx-runtime.js\":\"76a7318f316937d2\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react.js\":\"e49aef249db2cf5d\",\"/knowledge-medium/pr-preview/pr-724/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-724/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-724/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "216f33148aa6-6a479009",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/pr-preview/pr-724/\":\"466e347e54ba0014\",\"/knowledge-medium/pr-preview/pr-724/index.html\":\"466e347e54ba0014\",\"/knowledge-medium/pr-preview/pr-724/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/pr-preview/pr-724/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-724/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-724/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-724/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-724/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-724/app.css\":\"a58bda12f5404960\",\"/knowledge-medium/pr-preview/pr-724/assets/FacadeVFS-C2Z4mMAF.js\":\"398a2096e36a590d\",\"/knowledge-medium/pr-preview/pr-724/assets/OPFSCoopSyncVFS-BIIufmx5.js\":\"4594015c1a04a0e1\",\"/knowledge-medium/pr-preview/pr-724/assets/OPFSWriteAheadVFS-DwxzTVew.js\":\"dea1668f10d6155a\",\"/knowledge-medium/pr-preview/pr-724/assets/wa-sqlite-Bmmb2pND.js\":\"35e7609f17702a48\",\"/knowledge-medium/pr-preview/pr-724/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/pr-preview/pr-724/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-724/assets/wa-sqlite-async-tyqtzMgd.js\":\"dd4a17bb82ee27cf\",\"/knowledge-medium/pr-preview/pr-724/assets/worker-DGcEgAJ8.js\":\"8eacd926530f4a05\",\"/knowledge-medium/pr-preview/pr-724/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/pr-preview/pr-724/chunks/app-BSSLUBhD.js\":\"e4e403bc3a3d5fe7\",\"/knowledge-medium/pr-preview/pr-724/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/pr-preview/pr-724/index.js\":\"fdb2608bde893982\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/pr-preview/pr-724/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/pr-preview/pr-724/assets/AccessHandlePoolVFS-BaMj28SS.js\":\"cfc43bc17fd6fbe5\",\"/knowledge-medium/pr-preview/pr-724/assets/IDBBatchAtomicVFS-CYHTg2kE.js\":\"eccd680bbcefada1\",\"/knowledge-medium/pr-preview/pr-724/assets/MemoryVFS-DKaWCypN.js\":\"e21c1b0748d0a50f\",\"/knowledge-medium/pr-preview/pr-724/assets/SimpleOpfsFileSystem-L8d7VPIp.js\":\"1c6b8d59c12d7cb5\",\"/knowledge-medium/pr-preview/pr-724/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-724/assets/mc-wa-sqlite-Try-47CG.js\":\"213f6f24351722b6\",\"/knowledge-medium/pr-preview/pr-724/assets/mc-wa-sqlite-async-B19me2Ni.js\":\"daa243d64325f426\",\"/knowledge-medium/pr-preview/pr-724/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-724/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/pr-preview/pr-724/chunks/AccessHandlePoolVFS-BBieq76w.js\":\"cb2c00180e355cb7\",\"/knowledge-medium/pr-preview/pr-724/chunks/FacadeVFS-QXhkn__V.js\":\"1e0ddcba37f87fe9\",\"/knowledge-medium/pr-preview/pr-724/chunks/IDBBatchAtomicVFS-D6bR3QTq.js\":\"4bb5aff45bdc6b49\",\"/knowledge-medium/pr-preview/pr-724/chunks/MemoryVFS-qPO9kwTu.js\":\"df44d13f33e1470b\",\"/knowledge-medium/pr-preview/pr-724/chunks/OPFSCoopSyncVFS-CsjDr4qB.js\":\"932082db5f75879c\",\"/knowledge-medium/pr-preview/pr-724/chunks/OPFSWriteAheadVFS-DApFcX1a.js\":\"92523b2c65a39984\",\"/knowledge-medium/pr-preview/pr-724/chunks/Preview-Dnlw1NzK.js\":\"ece2b0eb0ae1adbd\",\"/knowledge-medium/pr-preview/pr-724/chunks/SimpleOpfsFileSystem-d97L-Q2N.js\":\"c54eba819af21e1a\",\"/knowledge-medium/pr-preview/pr-724/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/pr-preview/pr-724/chunks/card-_0LdS2Uh.js\":\"07e43f7509a97ac7\",\"/knowledge-medium/pr-preview/pr-724/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/pr-preview/pr-724/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/pr-preview/pr-724/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/pr-preview/pr-724/chunks/dist-Ft0GdQ2j.js\":\"cb6d747463df085b\",\"/knowledge-medium/pr-preview/pr-724/chunks/freezeExtensionImports-8sNA9Iyh.js\":\"0ad02f831dfccaf8\",\"/knowledge-medium/pr-preview/pr-724/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/pr-preview/pr-724/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/pr-preview/pr-724/chunks/mc-wa-sqlite-BzNGlHn_.js\":\"c50f39b90e7ed83f\",\"/knowledge-medium/pr-preview/pr-724/chunks/mc-wa-sqlite-async-6ce0atxw.js\":\"6c814c50863a69ff\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-BFohIt9U.js\":\"d6b3ed1ce5807391\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-BYW2x79R.js\":\"09ae06e1e99bf1ce\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-CVF9jJ4O.js\":\"4495399e7b46520b\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-D7SNMJw_.js\":\"7ca428e27f6cb17d\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-DJaSwNPa.js\":\"e933281a731cac41\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-DfpQwtL_.js\":\"fac8800acaee519e\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-Dl6qy1EV.js\":\"f167d754c1441895\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-OX8d2Diw.js\":\"9a857d5cafdc6928\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-dom-server-legacy.browser.production-CcXDRVFT.js\":\"73e2814ce9f27461\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-dom-server.browser.production-Co4R5fQP.js\":\"1f8d85a5710843f6\",\"/knowledge-medium/pr-preview/pr-724/chunks/react-dom-server.edge.production-DWHcpEQE.js\":\"793a55e3af4e8003\",\"/knowledge-medium/pr-preview/pr-724/chunks/server.browser-LYy1IgqM.js\":\"c42e20c587092c3b\",\"/knowledge-medium/pr-preview/pr-724/chunks/textarea-Dg_q3MIf.js\":\"cd2b1000445d67f4\",\"/knowledge-medium/pr-preview/pr-724/chunks/ui-DzMqAQQV.js\":\"592a13954ac6180f\",\"/knowledge-medium/pr-preview/pr-724/chunks/wa-sqlite-CvF_Er6h.js\":\"ac29d68dec0cb8bf\",\"/knowledge-medium/pr-preview/pr-724/chunks/wa-sqlite-async-BUib7LRr.js\":\"23becd19e465a426\",\"/knowledge-medium/pr-preview/pr-724/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/pr-preview/pr-724/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/pr-preview/pr-724/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/pr-preview/pr-724/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/pr-preview/pr-724/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/pr-preview/pr-724/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/pr-preview/pr-724/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/pr-preview/pr-724/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/pr-preview/pr-724/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/pr-preview/pr-724/src/App.js\":\"e9cb20a105052cd3\",\"/knowledge-medium/pr-preview/pr-724/src/appUpdate.js\":\"760639aea6457df3\",\"/knowledge-medium/pr-preview/pr-724/src/appVersion.js\":\"f438afa09c64a7ff\",\"/knowledge-medium/pr-preview/pr-724/src/bootstrap/initialLayout.js\":\"16e9b0cc6dd37aaf\",\"/knowledge-medium/pr-preview/pr-724/src/bootstrap/openWorkspaceData.js\":\"4d00bc5fd81075be\",\"/knowledge-medium/pr-preview/pr-724/src/bootstrap/resolveWorkspace.js\":\"1aec35631981a6e3\",\"/knowledge-medium/pr-preview/pr-724/src/bootstrap/workspaceBootstrap.js\":\"6efc9f6d8f27bc13\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockComponent.js\":\"8309a7e726f69c13\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockCrumbs.js\":\"d7a19b7aa92e59a8\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockEditor.js\":\"2b2c6323bf7fdef2\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockLoadingPlaceholder.js\":\"685a96d190c726a1\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockProperties.js\":\"6bd38f93eb212d9d\",\"/knowledge-medium/pr-preview/pr-724/src/components/BlockSearchPicker.js\":\"9a2373f45e322d11\",\"/knowledge-medium/pr-preview/pr-724/src/components/ConfirmBulkDeleteDialog.js\":\"72d810d4714bcbe8\",\"/knowledge-medium/pr-preview/pr-724/src/components/ConsentDialog.js\":\"16f770ee0123b0d1\",\"/knowledge-medium/pr-preview/pr-724/src/components/DividerHandle.js\":\"e4f3249cd50d98c1\",\"/knowledge-medium/pr-preview/pr-724/src/components/DraftEditor.js\":\"260cf6ff15ea0e83\",\"/knowledge-medium/pr-preview/pr-724/src/components/EmptyOutlinePrompt.js\":\"646eba88555332dd\",\"/knowledge-medium/pr-preview/pr-724/src/components/GutterPill.js\":\"f7ac4c7f8ddceb07\",\"/knowledge-medium/pr-preview/pr-724/src/components/Header.js\":\"4f005381c7713310\",\"/knowledge-medium/pr-preview/pr-724/src/components/LazyBlockComponent.js\":\"bf782d2ed7cb9a4c\",\"/knowledge-medium/pr-preview/pr-724/src/components/Login.js\":\"ea9d0f2679d057c4\",\"/knowledge-medium/pr-preview/pr-724/src/components/SourceReview.js\":\"9db1d05300992730\",\"/knowledge-medium/pr-preview/pr-724/src/components/ZoomableSurface.js\":\"31478cbda741aca1\",\"/knowledge-medium/pr-preview/pr-724/src/components/editModeKeepalive.js\":\"f62b97f34172f09a\",\"/knowledge-medium/pr-preview/pr-724/src/components/hiddenCharacters.js\":\"0bc1e9bc4779f858\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyDisplay/PropertyDisplayScope.js\":\"7e09c4da98213b6c\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"bd260de7dc91b9d7\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/RefPropertyEditor.js\":\"ba25d9513b5b70a0\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/RefTargetTypePicker.js\":\"2a935884835916a2\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/SelectPropertyEditor.js\":\"a3016a93353cdada\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/TypesPropertyEditor.js\":\"ca261e57d5a69283\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/defaults.js\":\"a836a583dd4d20a7\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/kernelValuePresets.js\":\"de12c06ab2b7b1f6\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/selectablePresets.js\":\"07535fdf014ff744\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyEditors/typesPropertyUi.js\":\"7a9faf38844a4995\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/AddPropertyForm.js\":\"85aed071129851dd\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/PropertyPicker.js\":\"2d469be67c7d042f\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/PropertyRow.js\":\"05db7b83f503ef23\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/Rows.js\":\"54b4a05d398b6fc6\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/actions.js\":\"4f1301ab796d5121\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/declarationOnly.js\":\"daa642cfcaf636ac\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/layout.js\":\"35d35db5184ed7eb\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/model.js\":\"e7c6693bcd6525bf\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/shapeUi.js\":\"2cf36a16ba0b004d\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/shapes.js\":\"d2663b3be2d1a25b\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/usePropertyEditingActivation.js\":\"9ad76ace79abceee\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanel/visibility.js\":\"0ef63dccb53aa513\",\"/knowledge-medium/pr-preview/pr-724/src/components/propertyPanelSections.js\":\"8a7844094a747482\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/BlockEmbed.js\":\"0ccc37866cd324b6\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/BlockLink.js\":\"4a418ce734502a2d\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/BlockRef.js\":\"086d7dce827efe4e\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/CompactReferenceLink.js\":\"db23f55856e15166\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/ReferenceLink.js\":\"7deb38d20db39894\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/cycleGuard.js\":\"6b6771b9f177d0cf\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/cycleGuardContext.js\":\"8cd6765d18806ebf\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/linkInteraction.js\":\"bc2e5554ce535a39\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/referenceLayout.js\":\"eef21104911b9a38\",\"/knowledge-medium/pr-preview/pr-724/src/components/references/useBlockRefAncestors.js\":\"7b2dec439f5fb735\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BlockGutter.js\":\"207de12a45343883\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BlockInfoDialog.js\":\"bb5b05736f81132f\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BlockReadText.js\":\"056e7cdd200efa8f\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BlockTypeBlockRenderer.js\":\"89bd99192256cd0c\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/BulletHoverCard.js\":\"606c7f87ad6960f3\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/CodeMirrorContentRenderer.js\":\"788d157c40e26093\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"62b0e36fb76a393c\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/ColumnResizeHandles.js\":\"39a2f5f9004e4497\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"ec572feb85932023\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/DefaultBlockRenderer.js\":\"1ac2c47b9ff63a02\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/LayoutRenderer.js\":\"c16e9aff2b1294a2\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/MarkdownContentRenderer.js\":\"0ebff23a83a38bb6\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/MissingDataRenderer.js\":\"af7f1ba171f6ef4f\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/PanelRenderer.js\":\"d965d72ee64871df\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4a78b9e8c209c59e\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/TopLevelRenderer.js\":\"a0d577266b71dc04\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/blockGutterMode.js\":\"e53f751f251ec0d8\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/blockTitleText.js\":\"a413d0f54b6f43b5\",\"/knowledge-medium/pr-preview/pr-724/src/components/renderer/layoutRootContext.js\":\"90e6a6f7ed1c7247\",\"/knowledge-medium/pr-preview/pr-724/src/components/typeChip/TypeChip.js\":\"cae2c10c078cec0e\",\"/knowledge-medium/pr-preview/pr-724/src/components/typeChip/chipStyle.js\":\"52138191656321d5\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/anchored-floating.js\":\"7e446ef82b216216\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/button.js\":\"ff779891cf748534\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/card.js\":\"9bb0779e451d0c5d\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/checkbox.js\":\"52c48ac8c2ae6a36\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/collapsible.js\":\"f7dd9f7e7701724b\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/command.js\":\"90b35d61ae94dfb4\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/context-menu.js\":\"e1c2cb7b6d2ad977\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/dialog.js\":\"04fd3c561af55374\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/dropdown-menu.js\":\"25d6cdfa4fd74f08\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/floating-listbox.js\":\"a9d26169760e0cf6\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/index.js\":\"d30b2022a6659418\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/input.js\":\"94a0911b95544b72\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/kbd.js\":\"2d236cab8cb1e0a9\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/label.js\":\"7c8c82e8a92b0065\",\"/knowledge-medium/pr-preview/pr-724/src/components/ui/textarea.js\":\"69052073d08b846e\",\"/knowledge-medium/pr-preview/pr-724/src/components/useEditModeYieldKeepalive.js\":\"d7eb3fc1d120847d\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/BootFallback.js\":\"0231ff16e25b4d9b\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/FocusedRowLazyMount.js\":\"fe50b2239f48186a\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/LazyViewportMount.js\":\"b19e2c564f723834\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/LocalDbCorruptionFallback.js\":\"1bf5630d658c2992\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/error.js\":\"b255422b1e00470f\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/lazyMountRegistry.js\":\"a19421f142837652\",\"/knowledge-medium/pr-preview/pr-724/src/components/util/suspense.js\":\"5d33ded1e227fdda\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/CreateWorkspaceDialog.js\":\"c9f5b4dafb5faecd\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/PendingInvitations.js\":\"2565f5310fc91137\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/SyncProgress.js\":\"91e65a70fbaa5b95\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/UnlockProgress.js\":\"222d31bab2a3dffd\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/WorkspaceKeyGate.js\":\"4be4e249ed3a5a35\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/WorkspaceSettingsDialog.js\":\"2d61d27a999439cf\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/WorkspaceSwitcher.js\":\"5d7d20d3b6f02063\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/WorkspaceSyncGate.js\":\"3775a346eac6c149\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/ConversionFlow.js\":\"7f9fc567bf4c841c\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/ConversionFlowHost.js\":\"711b557b314b78ef\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/EncryptionSection.js\":\"78a9427db08ae3cd\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/attachmentPrompts.js\":\"e9ce78290522620a\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/bundleFolderPrompts.js\":\"9cc2fe77e548536a\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/conversionFlowDeps.js\":\"9491383f9ebf679f\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/conversionFlowStore.js\":\"5d5c0826b4ada1dd\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/flowUi.js\":\"cda717e316e0596c\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/conversion/useConversionRun.js\":\"e51316e79326370c\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/keyUi.js\":\"89f879cc494ab5ac\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/useCloseOnKeyLoss.js\":\"3cdbb2ba513991ae\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/useCloseOnServerE2ee.js\":\"b414cce623c14708\",\"/knowledge-medium/pr-preview/pr-724/src/components/workspace/workspaceUnlocked.js\":\"61cfffadca502734\",\"/knowledge-medium/pr-preview/pr-724/src/context/backgroundSubtree.js\":\"4325afa3f75f9074\",\"/knowledge-medium/pr-preview/pr-724/src/context/block.js\":\"32709086ac7552f2\",\"/knowledge-medium/pr-preview/pr-724/src/context/layoutWsContext.js\":\"7002e41a8a3ca114\",\"/knowledge-medium/pr-preview/pr-724/src/context/propertyDisplay.js\":\"484ce2168730b117\",\"/knowledge-medium/pr-preview/pr-724/src/context/repo.js\":\"98e1e71790d1394f\",\"/knowledge-medium/pr-preview/pr-724/src/data/aliasClaim.js\":\"fabec98a69b99049\",\"/knowledge-medium/pr-preview/pr-724/src/data/aliasSeatNamespace.js\":\"fbd4db2fca5ecbc7\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/blockData.js\":\"e39d6ccd4fa4472e\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/blockType.js\":\"dc44baa5d134c8c7\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/changeScope.js\":\"cf1cf97cc01f31a5\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/codecs.js\":\"d5e39ba2b30e5b27\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/derivedData.js\":\"a97c738ab9f24a43\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/errors.js\":\"e98920c50a6f433b\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/events.js\":\"2237eeb664b2aedb\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/handle.js\":\"fa4bd4b2b7df3b5a\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/index.js\":\"fae40434c59cfcea\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/mutator.js\":\"af94c52e411d5c16\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/processor.js\":\"dd1a3b0984a56a51\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/propertySchema.js\":\"bfbc992702ed81f7\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/query.js\":\"08d14c6e92bffc06\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/sameTxProcessor.js\":\"f3cca7277af2b22c\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/schema.js\":\"fa4bd4b2b7df3b5a\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/tx.js\":\"fa4bd4b2b7df3b5a\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/typedBlockQuery.js\":\"8327763e13f38042\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/user.js\":\"77efd681dd6e2009\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/valuePresetCore.js\":\"447da0500126104b\",\"/knowledge-medium/pr-preview/pr-724/src/data/api/valuePresets.js\":\"fd54877cd03c0b91\",\"/knowledge-medium/pr-preview/pr-724/src/data/attachmentCleanerIOVerb.js\":\"3c76ee6853bb6dd6\",\"/knowledge-medium/pr-preview/pr-724/src/data/block.js\":\"1e476395c6f5b4ff\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockCache.js\":\"e04e34eeebb32e60\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockId.js\":\"3eb83c4c9cfc07bb\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockLiveness.js\":\"72329b23431311f1\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockMerge.js\":\"ff417dc8b2b090ca\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockSchema.js\":\"7b3218879f0fdc15\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockTypeLookup.js\":\"9cac22ca5404b63a\",\"/knowledge-medium/pr-preview/pr-724/src/data/blockTypes.js\":\"595ab133729f45cf\",\"/knowledge-medium/pr-preview/pr-724/src/data/childrenView.js\":\"916c6026cb71f1a9\",\"/knowledge-medium/pr-preview/pr-724/src/data/clientContext.js\":\"e30a21988f0a7813\",\"/knowledge-medium/pr-preview/pr-724/src/data/dbFileSiblings.js\":\"e2aaf53be2f47d97\",\"/knowledge-medium/pr-preview/pr-724/src/data/definitionSeeds.js\":\"1215dc6b458f244c\",\"/knowledge-medium/pr-preview/pr-724/src/data/derivedIds.js\":\"3b3de4db3963f91b\",\"/knowledge-medium/pr-preview/pr-724/src/data/drawnSubtree.js\":\"e0dd1b5cd53014f1\",\"/knowledge-medium/pr-preview/pr-724/src/data/facetBridge.js\":\"0cf5813864e0c425\",\"/knowledge-medium/pr-preview/pr-724/src/data/facets.js\":\"6a44798951924a6e\",\"/knowledge-medium/pr-preview/pr-724/src/data/globalState.js\":\"f54005cfd00ffba0\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/aliasClaimRederiveProcessor.js\":\"159707187ac4e5c7\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/ancestorBatch.js\":\"a44edfa96b361c09\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/blockTypeTypeifyProcessor.js\":\"632fd710a4840829\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/clientSchema.js\":\"18a644fd9911a828\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/commitPipeline.js\":\"415a0bfc3b6eb53a\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/devAssertions.js\":\"cb0808183fde520a\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/firstSync.js\":\"e3221781e097ca59\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/freshInitialLoad.js\":\"0b6e1224f4b26e43\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/graphBackfillClaim.js\":\"16a603e6f1b72b73\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/handleStore.js\":\"d960f78cb9f715aa\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/idleMarkerJobs.js\":\"7986d5a4ca332500\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/initialDownload.js\":\"cbdb3ee1250cd55d\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/initializeClientDatabase.js\":\"9da24ed69d876762\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/jsonCanonical.js\":\"b9a9d2fc8f8158e2\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/kernelInvalidation.js\":\"0bc567836a0bff7c\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/kernelProcessors.js\":\"2bde999933b8c621\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/kernelQueries.js\":\"6c2e40622d025e7d\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/mergeTypeMembershipProcessor.js\":\"6f5f757be8cd4246\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/normalizeReferencesProcessor.js\":\"0582a9b6556579d5\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/paneInteractionInvalidation.js\":\"0eb565de439d8b37\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/poolInstrumentation.js\":\"5b26ceb4fa02e674\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/processorRunner.js\":\"5c951bfa345aa53f\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyCellBackfill.js\":\"18bcc624d74c099d\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyChildMint.js\":\"faf2008b4f1bc3a5\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyChildrenProcessor.js\":\"2d3e7208a598b021\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3ae8a0b3cbf3443e\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyDefinitionSynthesis.js\":\"506beae581d5c4b9\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyEditRefusal.js\":\"a16d61fa049cf41a\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyKeyScan.js\":\"7e486941129f8f11\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertySchemaResolution.js\":\"7def0b8f2ddcde02\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/propertyValueEdits.js\":\"746c861da0afaf7b\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/raiseProtocol.js\":\"bcdba385c93047e3\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/readBatch.js\":\"5e1c77ac3fecd6af\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/readerCatchUp.js\":\"7579c0b656445d72\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/refProjection.js\":\"53ebfda595968d0c\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/referenceTargetLookups.js\":\"f4e3ae6070a94067\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/referenceTargetProcessor.js\":\"b7a874b006d02c64\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/replayMerge.js\":\"6f22a46acd1ef093\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/sqlBinds.js\":\"abce68b0912869aa\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7c4d8c16a7329605\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/arrivalProcessors.js\":\"9e2ffeb8392e34d8\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/invalidate.js\":\"245ffd7eef2ec0df\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/materialize.js\":\"5ea2679d7f5316df\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/observer.js\":\"92283b9c8dba5800\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/syncObserver/reconcile.js\":\"2ad9023ce0d8d97d\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/timingMetrics.js\":\"5e31017fa428903d\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/treeQueries.js\":\"1c7445b66994d92e\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/txEngine.js\":\"4f9e7643365b1f97\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/txSnapshots.js\":\"f830b9cd6f75cd5d\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/typedBlockQuery.js\":\"a9fc71020cc3ee5c\",\"/knowledge-medium/pr-preview/pr-724/src/data/internals/undoManager.js\":\"6ba4f6e09d8bb37a\",\"/knowledge-medium/pr-preview/pr-724/src/data/invalidation.js\":\"fec356210257d719\",\"/knowledge-medium/pr-preview/pr-724/src/data/kernelDataExtension.js\":\"8bb8b368dee52179\",\"/knowledge-medium/pr-preview/pr-724/src/data/kernelPage.js\":\"88683f285f157823\",\"/knowledge-medium/pr-preview/pr-724/src/data/kernelValuePresetCores.js\":\"ecc34521c72e4a36\",\"/knowledge-medium/pr-preview/pr-724/src/data/localDbCorruptionSignal.js\":\"b131dae0840948e5\",\"/knowledge-medium/pr-preview/pr-724/src/data/localDbStorage.js\":\"1d0eb6342ba8b3b1\",\"/knowledge-medium/pr-preview/pr-724/src/data/localDbVfs.js\":\"e258a8c488bb61a7\",\"/knowledge-medium/pr-preview/pr-724/src/data/localSchema.js\":\"1370991613fa0ae6\",\"/knowledge-medium/pr-preview/pr-724/src/data/maintenance.js\":\"d83987766ee65893\",\"/knowledge-medium/pr-preview/pr-724/src/data/mergeProperties.js\":\"72f4268fddfdf540\",\"/knowledge-medium/pr-preview/pr-724/src/data/metricsConsoleHook.js\":\"90ae77357563f02a\",\"/knowledge-medium/pr-preview/pr-724/src/data/migrationsPage.js\":\"d360db79b89a9657\",\"/knowledge-medium/pr-preview/pr-724/src/data/mutators.js\":\"823ccda246a16002\",\"/knowledge-medium/pr-preview/pr-724/src/data/orderKey.js\":\"0b70e3adc4cb77d3\",\"/knowledge-medium/pr-preview/pr-724/src/data/orderKeyPlacement.js\":\"5cb3404ec4d92922\",\"/knowledge-medium/pr-preview/pr-724/src/data/outlineSurface.js\":\"6e036f0383daf92c\",\"/knowledge-medium/pr-preview/pr-724/src/data/pendingEditorContent.js\":\"4c88d5769d91a0a1\",\"/knowledge-medium/pr-preview/pr-724/src/data/pendingUploadsSql.js\":\"79499fdf7c4d1c33\",\"/knowledge-medium/pr-preview/pr-724/src/data/pluginStateExtensions.js\":\"586947c0cae9541d\",\"/knowledge-medium/pr-preview/pr-724/src/data/powerSyncLogger.js\":\"84eb23ab5679fdae\",\"/knowledge-medium/pr-preview/pr-724/src/data/projectorRuntime.js\":\"76e29998f4263096\",\"/knowledge-medium/pr-preview/pr-724/src/data/properties.js\":\"66ca75be365df42d\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertiesPage.js\":\"5563d5a715d7f78f\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyChildren.js\":\"dcfc466af7b6c302\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyDefinitionFanout.js\":\"87281590ab552968\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyDefinitionMetadata.js\":\"8b008969e24702a2\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyDefinitionRegistry.js\":\"b9d763fd0ce3e1cd\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyDisplayMode.js\":\"e505cc05a89f649e\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertyRowCreation.js\":\"5dde861e53a779cf\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertySchemaCreation.js\":\"396d36f4f01098cb\",\"/knowledge-medium/pr-preview/pr-724/src/data/propertySeeds.js\":\"f1ba0b054510c3f2\",\"/knowledge-medium/pr-preview/pr-724/src/data/recentsPage.js\":\"e2af6e377127a8f3\",\"/knowledge-medium/pr-preview/pr-724/src/data/refTargetComparableProperty.js\":\"3b711d83b205cc80\",\"/knowledge-medium/pr-preview/pr-724/src/data/referenceBlock.js\":\"3edb6e038eb049ae\",\"/knowledge-medium/pr-preview/pr-724/src/data/rejectedUploads.js\":\"1ac9fb55894737f6\",\"/knowledge-medium/pr-preview/pr-724/src/data/releasePowerSyncConnection.js\":\"e771f5162e7f6b8f\",\"/knowledge-medium/pr-preview/pr-724/src/data/repo.js\":\"9a625ad334fd724e\",\"/knowledge-medium/pr-preview/pr-724/src/data/repoProvider.js\":\"d480ff7b8db89173\",\"/knowledge-medium/pr-preview/pr-724/src/data/rowProperty.js\":\"37f98c2644b5d834\",\"/knowledge-medium/pr-preview/pr-724/src/data/searchFilter.js\":\"d1d662e36ed05623\",\"/knowledge-medium/pr-preview/pr-724/src/data/seedIdentityLedger.js\":\"db74282f1c8c49b7\",\"/knowledge-medium/pr-preview/pr-724/src/data/stateBlocks.js\":\"1ab0754a93cf95b4\",\"/knowledge-medium/pr-preview/pr-724/src/data/structuralEditPolicy.js\":\"b19657af1ddb98b4\",\"/knowledge-medium/pr-preview/pr-724/src/data/structuralInsert.js\":\"b8e1a9f4c6c97b12\",\"/knowledge-medium/pr-preview/pr-724/src/data/subtreeDelete.js\":\"bffe4418809b02da\",\"/knowledge-medium/pr-preview/pr-724/src/data/syncStreamLock.js\":\"8e4b695f47511943\",\"/knowledge-medium/pr-preview/pr-724/src/data/syncedTableSqlRecognizer.js\":\"6e2400079f45f405\",\"/knowledge-medium/pr-preview/pr-724/src/data/syncedTableWriteGuard.js\":\"23c4452bf133e3b4\",\"/knowledge-medium/pr-preview/pr-724/src/data/targets.js\":\"714205e1696bb66c\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeColors.js\":\"469cb0db17fed8f6\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeDefinitionMetadata.js\":\"99e8e00c7cb9b226\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeDefinitionRegistry.js\":\"bf6647d59e1e4672\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeExtraction.js\":\"ee836e8a4946d368\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeInitialValues.js\":\"fc3d7b9a84729540\",\"/knowledge-medium/pr-preview/pr-724/src/data/typePropertyGroups.js\":\"9a53d054ea688a97\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeSeeds.js\":\"10219f32ee93e35e\",\"/knowledge-medium/pr-preview/pr-724/src/data/typeTagger.js\":\"5e74b6f66dcc6eb2\",\"/knowledge-medium/pr-preview/pr-724/src/data/typedRecords.js\":\"39849b20abc00d79\",\"/knowledge-medium/pr-preview/pr-724/src/data/typesPage.js\":\"fc018e658519d6bf\",\"/knowledge-medium/pr-preview/pr-724/src/data/userPrefs.js\":\"1ab05d8e2b956f87\",\"/knowledge-medium/pr-preview/pr-724/src/data/userSchemasService.js\":\"aaa6ce619e764707\",\"/knowledge-medium/pr-preview/pr-724/src/data/userTypesService.js\":\"f3242b2ebf7b92d8\",\"/knowledge-medium/pr-preview/pr-724/src/data/valuePresetRegistry.js\":\"d07c753f4006c0aa\",\"/knowledge-medium/pr-preview/pr-724/src/data/visibleChildren.js\":\"9eb604a9c3a95e0f\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaceConversion.js\":\"5f52e891529dda16\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaceFirstSync.js\":\"ba88335215bd44a9\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaceIdNamespace.js\":\"cc20773271e0c5ff\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaceSchema.js\":\"4a2da05399872abc\",\"/knowledge-medium/pr-preview/pr-724/src/data/workspaces.js\":\"3db067274a2f9453\",\"/knowledge-medium/pr-preview/pr-724/src/data/writeAheadLog.js\":\"929a83217a7a9b9a\",\"/knowledge-medium/pr-preview/pr-724/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/pr-preview/pr-724/src/editor/BlockPasteShellDecorator.js\":\"e7d42db9adc3694a\",\"/knowledge-medium/pr-preview/pr-724/src/editor/atTrigger.js\":\"4423dff2d6d6e3ab\",\"/knowledge-medium/pr-preview/pr-724/src/editor/autocomplete.js\":\"6e46ff0ae3d175db\",\"/knowledge-medium/pr-preview/pr-724/src/editor/codeMirrorExtensions.js\":\"69bb2aef5e475969\",\"/knowledge-medium/pr-preview/pr-724/src/editor/contentFlush.js\":\"07665e2c4f7b763f\",\"/knowledge-medium/pr-preview/pr-724/src/editor/defaultInteractions.js\":\"bfdb8740a0aa774d\",\"/knowledge-medium/pr-preview/pr-724/src/editor/editSettleSignal.js\":\"727adde7dc5dce6d\",\"/knowledge-medium/pr-preview/pr-724/src/editor/heldCompletionEnter.js\":\"40df00c2b20d6384\",\"/knowledge-medium/pr-preview/pr-724/src/editor/insertImage.js\":\"c6e5e45060f7ec53\",\"/knowledge-medium/pr-preview/pr-724/src/editor/openReference.js\":\"89f179a27ba0b57c\",\"/knowledge-medium/pr-preview/pr-724/src/editor/referenceCompletionRange.js\":\"3c2d509fe4382fd0\",\"/knowledge-medium/pr-preview/pr-724/src/editor/referenceTargetTypes.js\":\"291eeb9a0c76bb2a\",\"/knowledge-medium/pr-preview/pr-724/src/editor/syntaxContext.js\":\"8e62cde6527405a7\",\"/knowledge-medium/pr-preview/pr-724/src/editor/triggerMatch.js\":\"23f191ae77aeecb7\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/AppRuntimeProvider.js\":\"e2ec9d85e8564feb\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/BlockFocusShellDecorator.js\":\"f59db956036f0452\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/ExtensionRenderBoundary.js\":\"a64d03db70ad63ef\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/PanelContentRecovery.js\":\"86c411f140018bcc\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/apiCatalog.js\":\"3b14f57215d4b786\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/appRuntimeController.js\":\"bcebb84478725b69\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/approveExtensionHere.js\":\"34f9f95c5398001c\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/armedCutAppMount.js\":\"10acd4752470adac\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/batchableKeyedStore.js\":\"87a441debb922ad7\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/blockInteraction.js\":\"884a2befabbd61d1\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/blockSelectionAction.js\":\"d87fb2308689f4e7\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/buildApprovalRecord.js\":\"ef7082bba923488c\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/compileExtensionModule.js\":\"9fe67a3675cfafbd\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/compiledModuleCache.js\":\"cf78c0445fa246e5\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/confirmExtensionApproval.js\":\"ae2cee74817d25ed\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/continuousGestures.js\":\"6a2a51656ef7b0fa\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/core.js\":\"fd1878df9220d136\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/defaultRenderers.js\":\"33d78d14078c8e91\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/definitionFanoutAppMount.js\":\"f02d1f274059899d\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/dialogAppMount.js\":\"6edfb6a62478108a\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/dynamicExtensionSeeds.js\":\"c6b1b41116451b27\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/dynamicExtensions.js\":\"55f8ae39221baedd\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/exampleExtensions.js\":\"64393b8050992903\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionApprovalStatus.js\":\"705356b2a2b2949c\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionImportPolicy.js\":\"0ddc57c8d45d5176\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionLoadErrorToast.js\":\"72cadb8b351c6e03\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionLoadErrors.js\":\"f5bc0f1000953ca1\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionLookup.js\":\"2cacc58e2303b218\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionToggles.js\":\"a34644f73fa85bdc\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionUtilitiesCss.js\":\"2460b29f4346c389\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/extensionsUnderReview.js\":\"0975466f1c3934b7\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/kernelPageDeletionGuard.js\":\"ef81dd15682761cb\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/liveRuntime.js\":\"4372f47cd1b1665f\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/normalizeExtensionSource.js\":\"6ce65d17117a6112\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/openExtensionsSettings.js\":\"ec5c2395fc44520f\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/overridesCache.js\":\"460a6330e81c31cd\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/pluginIds.js\":\"911d7d06ca9630e9\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/processorRejectionToast.js\":\"4643c81d4f251c48\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/runtimeActions.js\":\"a838ad0f41bd294b\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/runtimeContext.js\":\"2638ff02e56ca2fc\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/staticAppExtensions.js\":\"0002c0ec28c365a9\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/staticDataExtensions.js\":\"6c050f21224006d4\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/toastAppMount.js\":\"b67fcd17960ce7a6\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/transpileExtension.js\":\"99d1b01a161a8d34\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/useOverrides.js\":\"c58afe3546b5bb8d\",\"/knowledge-medium/pr-preview/pr-724/src/extensions/useShortcutSurfaceActivations.js\":\"98935cca94e7032b\",\"/knowledge-medium/pr-preview/pr-724/src/facets/discoverToggleTree.js\":\"2a4f308c6c05a559\",\"/knowledge-medium/pr-preview/pr-724/src/facets/facet.js\":\"50def695e320dbb5\",\"/knowledge-medium/pr-preview/pr-724/src/facets/resolveAppRuntime.js\":\"4facdf7208c87c00\",\"/knowledge-medium/pr-preview/pr-724/src/facets/runtimeEvents.js\":\"605520420e07cd06\",\"/knowledge-medium/pr-preview/pr-724/src/facets/togglable.js\":\"61f46ea6cba67ab8\",\"/knowledge-medium/pr-preview/pr-724/src/facets/variantFacet.js\":\"98b78feb7454ae4d\",\"/knowledge-medium/pr-preview/pr-724/src/facets/verbFacet.js\":\"6598b123084a92fd\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/block.js\":\"deca25def3ef9533\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/focusedChild.js\":\"98289357e5657581\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/propertySchemas.js\":\"fb1c7d03f2018045\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/typeRegistry.js\":\"3dfa9fd8f723fcdb\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useAncestorCrumbs.js\":\"1acd650a5fe65f16\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useAutocompleteListbox.js\":\"01ff51785d8445d1\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useDebouncedSearch.js\":\"fa6737a91f2a9c02\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useDebouncedValue.js\":\"08870af21bfc288a\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useFacetValue.js\":\"4cc994c4bffd3db5\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useIsFocalRender.js\":\"dbed1538dc9fbf52\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useIsReadOnly.js\":\"f9679adab2a0ea2f\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useMaterializeBacklog.js\":\"23597ff3d2973e36\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useMinuteClock.js\":\"f5fa344711cd6a4e\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/usePanelLayoutProjection.js\":\"9065b1e4e633dca9\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/usePendingInvitations.js\":\"1890027b33bfed74\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useRendererRegistry.js\":\"a94a22da8cc6dc2d\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useRetainedFieldRows.js\":\"9020a8533cc19b41\",\"/knowledge-medium/pr-preview/pr-724/src/hooks/useWorkspaces.js\":\"8a0b301b15ad471c\",\"/knowledge-medium/pr-preview/pr-724/src/lib/utils.js\":\"c4bced0786134d54\",\"/knowledge-medium/pr-preview/pr-724/src/main.js\":\"7b2e774b86d646d9\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/MarkdownImage.js\":\"9cea777a723c4a57\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/blockSeparators.js\":\"5914fddf96b26c2a\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/context.js\":\"eb29b0130832aafa\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/defaultMarkdownExtension.js\":\"b4bf0ce6f9614888\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/extensions.js\":\"c07dd2e1d0b4eada\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/renderMarkdownHtml.js\":\"46120c757878f50e\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/sourceLines.js\":\"b5b02f1082937d1b\",\"/knowledge-medium/pr-preview/pr-724/src/markdown/sourceSpan.js\":\"2bb7322e65e84dc6\",\"/knowledge-medium/pr-preview/pr-724/src/minimal-editor.js\":\"6029c5bae4edbbd0\",\"/knowledge-medium/pr-preview/pr-724/src/paste/armedCut.js\":\"b84167f2eda5413d\",\"/knowledge-medium/pr-preview/pr-724/src/paste/captureMediaVerb.js\":\"f710198a98bf84a5\",\"/knowledge-medium/pr-preview/pr-724/src/paste/clipboard.js\":\"d09f0a594aa441d9\",\"/knowledge-medium/pr-preview/pr-724/src/paste/decision.js\":\"74c780846264e8b0\",\"/knowledge-medium/pr-preview/pr-724/src/paste/operations.js\":\"0a22f3a57f18663a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/account-header/AccountHeaderItem.js\":\"c72d451c07f0cc55\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/account-header/index.js\":\"7b0eb9c05fa3f98e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0cf1f7f5cf3cda1e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/askAgent.js\":\"729e305615e8adcf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/askedStore.js\":\"87cb66e7ea378df7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ba40079efbf1d495\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/chipState.js\":\"ddcd29fdaaa7f100\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/dataExtension.js\":\"fc5bdccf6be234dc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/index.js\":\"27394cdaabb2ce30\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"304b59a1428351dd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/retryAgent.js\":\"be893902d4ca5e4f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-dispatch-companion/schema.js\":\"b25fe28fe35c9b16\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/AgentTokensDialog.js\":\"12c321ff4e428609\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/BridgePairingDialog.js\":\"1e9cd776255d3bce\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/addMedia.js\":\"bc1058ae45a1a0a5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/backlinks.js\":\"36c9172ecef09e9a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/block.js\":\"6133a0b1bd35200d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/context.js\":\"8a0634d7a63b2956\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/displayIds.js\":\"873afed69bc2c4a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/index.js\":\"71d4b19cafad42e4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/outline.js\":\"28dee4a4d8887985\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/properties.js\":\"0abd489d74cc2520\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/refs.js\":\"30eddfbe0e82fa9c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"794944522f90fe74\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/search.js\":\"0eb20f4bd13322ff\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/shared.js\":\"1f03b1061e1e28a5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"9b50dc7dc90ebaad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentViews/text.js\":\"18961d386cf10d11\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/agentWrites.js\":\"3fbc9a243c96cded\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/authoringCatalog.js\":\"2077b225194a0ff0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/blockRefTargets.js\":\"f528ee97a5743b27\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/bridge.js\":\"e654b7dc9866f875\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/bridgeLoop.js\":\"b08a712d78d49c39\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/changeHistory.js\":\"4515fe7fcdf1294b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/commands.js\":\"0d5431a1613aa8a6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/commentsCommands.js\":\"1b65b1e232bfc4eb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/dataExtension.js\":\"dd97b2f2202aab33\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/dataModelGuide.js\":\"6d820a172c3d4047\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/dayPropertyInputs.js\":\"5d73bf4537372bfd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/describeRuntime.js\":\"e7410f8ced626a68\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/extensionLint.js\":\"79fce1637b1e470f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/grainAudit.js\":\"39d48db558207432\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/healthCommand.js\":\"a16d19f392ddda9d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/index.js\":\"24dd8910658396b9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/presetIdentity.js\":\"768dadaf841c1c74\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"55b83b48d02dc5f6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/readMedia.js\":\"05a33e3122680938\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/schema.js\":\"971a079c2a45221a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/serialization.js\":\"1860d11d68db7328\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/targets.js\":\"d30540be577d5c68\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/tokens.js\":\"dcef8cc851f1ea36\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/watchEvents.js\":\"03292f2bd885e092\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/workspaceGuard.js\":\"08568b18d9a62dd2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/agent-runtime/writeCommands.js\":\"10a335b2395fb2a8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/AliasCollisionToast.js\":\"715b668d450fe598\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/DuplicateNameBanner.js\":\"f4d66f07cb12f3e0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/collisionMerge.js\":\"d16a0eb459ef9f8d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/dataExtension.js\":\"f20aa877643eef7e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/index.js\":\"0ad294a38ddfaa4f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/mergeCollisionAction.js\":\"4dd30382caf25cad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/pageStyling.js\":\"99d4a34819dcd753\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/rejectionToast.js\":\"d6ab3a171b076569\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/alias/syncProcessor.js\":\"c176b94a04c7334e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/actions.js\":\"c5a8c288f791629c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/addComment.js\":\"12bcd8aed077bd39\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/anchor.js\":\"cef36091c9efda62\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/anchorState.js\":\"086ac4f04e60e5d9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/commentCard.js\":\"66f2be75a6e3f9a3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/commentLinks.js\":\"59cf9af84f266599\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/commentMoveActions.js\":\"34d10891bdb2e0fc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/commentTargetPicker.js\":\"443a644aec10f174\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/confirmThreadDeletion.js\":\"16fda6431ad9bd58\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/container.js\":\"9e0c440c2c8d0dd9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/dataExtension.js\":\"7605733256ce8bc1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/deleteComment.js\":\"c8c9ee3fcc974772\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/highlights.js\":\"581e63d24fd66c4f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/index.js\":\"d034ccc0f1e599bc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/linkedCommentsPill.js\":\"e83314b86b3537f4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/margin.js\":\"7214904859a67130\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/marginAnchorLinks.js\":\"4b96b279a433627a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/marginSchema.js\":\"a21ca401441a154d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/newComment.js\":\"00c36ae0427870af\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/placement.js\":\"898a7ce8e56489a2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/queries.js\":\"d3f4e22e2507bf75\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/quotePosition.js\":\"3fa19ffde9b9741e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/quotedIn.js\":\"fafefb3a9591ece5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/quotedRange.js\":\"3718620a5e8a629f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/rangeRefs.js\":\"0be3a11fae96f356\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/readHighlights.js\":\"646733654384eb48\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/readSelection.js\":\"19633b9781af465b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/readSelectionUi.js\":\"71de21a08fbbd695\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/reanchor.js\":\"58455cb0f5402dcc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/schema.js\":\"db39aab67a483627\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/scope.js\":\"119dd6c79d631f32\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/scopeThreads.js\":\"97a4e6315cca5e44\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/splitRetarget.js\":\"8af9e935e32fbda6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/suggestionCard.js\":\"dd60df93cbeea5bf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/suggestions.js\":\"96c5c3c5b7389886\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/summaries.js\":\"173e21cbe74546de\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/summaryBatch.js\":\"081fd88b6831d1a6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/surface.js\":\"a8d77e3996bb853c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/threadNavigation.js\":\"c7d65e8f0841bacd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/threads.js\":\"5aadf719b37ad985\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/ui.js\":\"1220efd00f4374ba\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/annotations/uiStore.js\":\"f40793db84cc4f5a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-intents/appIntents.js\":\"f3114fa2af31392c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-intents/confirmSharedContent.js\":\"b1123bdd48f0a379\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-intents/index.js\":\"c206874abd8641ae\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-update-prompt/index.js\":\"495752a232d89640\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/app-update-prompt/status.js\":\"b7d2c10de139328a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"e6aeccd020f2c8a6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/MediaBlockRenderer.js\":\"dbc876fa5ce1c119\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/MediaDownLaneReplicator.js\":\"ff0f6120134203ff\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/MediaUploadReconciler.js\":\"167de9e567211cdb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/assetDownLane.js\":\"65266be730d0bf81\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/assetResolver.js\":\"a6ddc2c8b0b61d94\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/assetUpload.js\":\"d82de88648ec1e68\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/attachmentCleanerIO.js\":\"e41eaad526d575b0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/supabaseAuditIO.js\":\"5a2525e180d9c229\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/blobStore.js\":\"bf5b2f3b89de61c8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/browserMedia.js\":\"19f6680d964b8558\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/byteStore.js\":\"12c5cbfd29cbf8a7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/cleanerIO.js\":\"4e1a6739bef11349\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/cleanupAttachments.js\":\"6590eeccb1cf5f9c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/dataExtension.js\":\"68e3c8ae3818f78a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/downLane.js\":\"09c40891714f377a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/index.js\":\"c58ee1a345c51858\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/insertImageContribution.js\":\"d52862e32aeb6700\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/laneArming.js\":\"01c08a55d30888d7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/laneLock.js\":\"9eb6271a1c9fd7b3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaBlock.js\":\"ce71a3a8da3c22ba\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaCapture.js\":\"85d191caa84d83fb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaLanes.js\":\"1a9a025419ab3600\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaViewers.js\":\"5b1539a96ba927e7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/mediaViewersFacet.js\":\"e4101bd372b8edb1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/pasteCapture.js\":\"86394ff8dc1bc7ce\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/resolver.js\":\"1cad117b12136fd7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/retryUploadsAction.js\":\"438d0f69ae3747c7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/storagePaths.js\":\"c9235a412a1d3496\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadDrain.js\":\"5ae8a2575b86af1b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadLaneStatus.js\":\"8707e8f7d4d55962\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadReconcile.js\":\"9edd50f9074f0fdc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadRecovery.js\":\"1deb93ba08f8ebed\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/uploadStore.js\":\"98b71240edbab56c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/attachments/useAssetObjectUrl.js\":\"5a829d3eb6e69c07\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"606dc9f3e18c7b93\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f87505a4dd907b72\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/facet.js\":\"80c4730c165b27c9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/index.js\":\"1f50ea1a43737242\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks-view/prop.js\":\"22439f80539a6c74\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/BacklinkFilters.js\":\"7850bac4bfeef14b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"a7106b67226a31d4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/BlockEntry.js\":\"d65efe0ce6ec6ef9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/LinkedReferences.js\":\"20febcfad681d449\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"990fea7549563aa5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/dailyNoteDefaults.js\":\"c4ac4ca72c80dea5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/dataExtension.js\":\"a9e0a139803a42c0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/edgeExclusions.js\":\"6a469880faf26873\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/filterProperty.js\":\"f46589c19eb99ecf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/index.js\":\"1b8049fe364ea930\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"4def3e0d49cfd61e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/applies.js\":\"a7c069eb80513320\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/countQuery.js\":\"e8449379fdad8f38\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/expansionStore.js\":\"a54a28bfea1c40b7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/index.js\":\"ea76248d9fb67c69\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7896ff9fe5ef55e5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/presentationInvalidation.js\":\"7c47347ae488ef61\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/propertyEditorOverride.js\":\"186e974ebecf8b32\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/propertyFilter.js\":\"459d73ccfc1f7b36\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/query.js\":\"ae62cdbf41c66e6e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/resolveFilter.js\":\"c96df1413790b98d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/sourceBatch.js\":\"e1ddaca6869de5eb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/sources.js\":\"75a649a3ce3dd6dc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/useBacklinks.js\":\"48b51df699755b3b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"8bbcf1043d30e8d3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/BirthdayCelebration.js\":\"66274cab5bba7af6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/BirthdayOverlay.js\":\"fee3117b9fb4ba46\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/gate.js\":\"b1d1d7cee2e3b6ce\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/index.js\":\"391f6ee540b7f84a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/birthday/wolfTheme.js\":\"40c51cdd02ab81de\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/BlockDragLayer.js\":\"c749b171d9f8d334\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/dragController.js\":\"de788da5693bef47\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/dropTarget.js\":\"27b9d40c35e905fb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/index.js\":\"ec9be13ace3c72b9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-drag/projection.js\":\"e6745b540557e675\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-info/BlockMetaCard.js\":\"eb09a7b1b38387a3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-info/index.js\":\"15fd9148a9f78a30\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/AddTagDialog.js\":\"de90938c815e0c8f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"ce28961c58c50ce1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/TagNameIssueHint.js\":\"3508b6f9abd26114\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/addTagAction.js\":\"f6e19954f7103d98\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/appendTag.js\":\"f5420935316d8462\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/config.js\":\"d3614df8bb2c8e84\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/dataExtension.js\":\"03442342270852d4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/index.js\":\"965d17a5d9d00084\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/block-tagging/propertyEditorOverride.js\":\"2e1179ac0945fa50\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/BreadcrumbList.js\":\"c2742c58c2e49a8f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b1eeca7624ea6c63\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/Breadcrumbs.js\":\"30dda77a30bddd71\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"55b4f19f55d18483\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"13b09de1a03bbd20\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/index.js\":\"03c8d71cdf6c65d4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"5fc76c670e3ded51\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/CharacterCountItem.js\":\"4b6bbce449279631\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d2e278daedd410a7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/actions.js\":\"b21a3e377fd98023\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/blockType.js\":\"af7fb25bac38d508\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/charCount.js\":\"504f8f6e361d60fa\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/dataExtension.js\":\"46e6f26d1e22aac8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/index.js\":\"7cd7ff35db2e08ad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/profiles.js\":\"fa9a3b44d69a98b5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/properties.js\":\"fcb014af9e767d4d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/subtree.js\":\"d6affb975db59d81\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/character-counter/textCounts.js\":\"f55a5dd594c8d70d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/colemak-keybindings/index.js\":\"81078762ce51013f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/CommandPalette.js\":\"f0b769c3fd88407b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/HeaderItem.js\":\"747d75d0df743bed\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/context.js\":\"aad5fd07b0b0b892\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/index.js\":\"cf74b7cb70cf95c1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/selection.js\":\"96f5f2c74e740918\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/toggleStore.js\":\"78cf88fc8929103d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/command-palette/useCommandPaletteActions.js\":\"54a45eef2373ec64\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/ContributorBadges.js\":\"ecffa9c98438bf35\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/ProfilePicture.js\":\"7783abc2709ba9d9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/author.js\":\"713a647164dfa308\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/codeMirrorExtensions.js\":\"0bf7893c1220430e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/dataExtension.js\":\"4c939b6c3511ffc6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/index.js\":\"f67be342b1b1fcc9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/mentionAutocomplete.js\":\"02b183a939716ce8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/processor.js\":\"b2852a2b8de062d0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/profiles.js\":\"b6b8d3b978c4e28e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/queries.js\":\"b129f1f6e6869a6f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/schema.js\":\"add7aed35cf576e8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/contributors/useCommentAuthor.js\":\"a80ac7128e7c8162\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"eebd87b07aee261c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/followOrigin.js\":\"826e4b86980ed469\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/index.js\":\"44172d85aa37f44e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"ee6a6c6b83c98d9c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"edb4c4541a52a1c3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/CalendarGrid.js\":\"31852c849d88200a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DailyNotePicker.js\":\"a800dff7cce99dc7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"bd2af769cc0077cc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DateNavDecorator.js\":\"34bd57dc6ed58012\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DateScrubOverlay.js\":\"ecad186fe004d7c4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DayPropertyControl.js\":\"44fc16a029c6f3d1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/DayValueReferenceControl.js\":\"4d647d047493a0a1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/HeaderItem.js\":\"7cd5436ccd8f8391\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/ReschedulePicker.js\":\"325efeb8bd8924f9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/SpreadDatesDialog.js\":\"16ef24b8748200a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/actions.js\":\"ec42e56dc63dfe07\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/blockDateAdapter.js\":\"8d7ba2c808840eb8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/calendar.js\":\"0a892f27cb7ef017\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dailyNotes.js\":\"87a27c88af82ae3a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dataExtension.js\":\"6584487022b6ab4f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dateScrubActions.js\":\"76184323b49f81d3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dateScrubGesture.js\":\"a5c8fb92937f71b5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dateScrubGestureActions.js\":\"32fcbba81fa45ecd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3a5c3c1562999b70\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dayProperty.js\":\"126e1f1131beb245\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"389f71d1d1fdd08b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/deletionGuard.js\":\"2a92e39ade5c2d42\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/dueQuery.js\":\"dcdc57dc717092b4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/index.js\":\"052e3a665e44174a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/landing.js\":\"ef22ac1b0398f93a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/localSchema.js\":\"e2659dc92b8704f5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/referenceDateAdapter.js\":\"7facf93c550de9eb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/rescheduleAction.js\":\"a39ed67a1c3b9a6f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/schema.js\":\"4a1b47f31caf5972\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/spreadBlockDates.js\":\"a52efc18ec69fa61\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/spreadDatesAction.js\":\"8c68a10c6ef0a8e1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/today.js\":\"3692645854ffa719\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"efdbe4b659644a0f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"dcd9c14254b59e0c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/audit.js\":\"a54ae84a6c1fb6e4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/auditAction.js\":\"aa25576c2839c450\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/auditRanges.js\":\"10a5096b41295459\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/diagnosticsSource.js\":\"0b5fae73f21ad82e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/divergenceScan.js\":\"082f95c2739b4faf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/index.js\":\"e15175184b724ea2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/propertyChildrenChecks.js\":\"45239c4294573bad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/referencesMirror.js\":\"fb488e53460f2c9d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/rowJson.js\":\"640f21b8089ed93b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/schedule.js\":\"4fc7f19f213e16c4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/data-integrity/store.js\":\"46211bb3e795826a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-maintenance/action.js\":\"ff06387631ab6a4c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-maintenance/index.js\":\"4539bddffcd18bdf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-maintenance/plugin.js\":\"cad9031d05302007\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"0f5269f137bf56dd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/actions.js\":\"876d4c7137627743\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/changeMarker.js\":\"0f53f78b59e3e2e9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/diagnostics.js\":\"2590163014b96abf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/fileSystemAccess.js\":\"d6d963446d503e07\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/filenames.js\":\"9a5bb651c1150884\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/index.js\":\"507ef9190c0fc833\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/mirror.js\":\"9fb78463eab50cc9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/runLock.js\":\"74a56308c27df13d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/runtimeHealth.js\":\"ca2a07a99b1825c6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/schedule.js\":\"905b322b3ae39f3f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/db-mirror/store.js\":\"ae8e6c2adf502c06\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/default-themes/index.js\":\"ccb8ac4cb6e750a2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/default-themes/themes.js\":\"31a0a2c18fade605\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/diagnostics/facet.js\":\"1e4ae7e71b9e5880\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/diagnostics/useDiagnostics.js\":\"0bb3b63c4df76787\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extension-prompts/dismissals.js\":\"aa4a7a45af4b68d1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extension-prompts/index.js\":\"cbe122945bf38a25\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extension-prompts/status.js\":\"da8a8f7d7431c3bf\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extension-prompts/store.js\":\"dfe88d12eb9efede\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c8f53e91c75c3ebe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8183a6088dfa84bc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/actions.js\":\"0bb661347c362157\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/config.js\":\"6c9e079afc11220b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/dataExtension.js\":\"89b4328e5318de43\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/effect.js\":\"3d886f2977638e08\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/index.js\":\"082ecbc44e433d23\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/propertyEditorOverride.js\":\"ec5c24ecefd7ce46\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extensions-settings/useToggleTree.js\":\"3053b207480400a0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/ExtractTypeDialog.js\":\"619215b35bfe2f12\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"9e1e49d29fb910aa\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/PropertyShapePicker.js\":\"e65727d324558f59\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/action.js\":\"e9def3f4f29ef2d7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/extract-type/index.js\":\"01ad7d73e31eb8ce\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/FindReplaceDialog.js\":\"5e764b5f684fd5c2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/HeaderItem.js\":\"9f6718b532a5adf7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/dataExtension.js\":\"c9fb72b8ef33a8e7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/index.js\":\"ecfff3f4ec739d02\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/search.js\":\"39f24bf6f217c07f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/toggleStore.js\":\"3b91064f4f331576\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/LocationPropertyEditor.js\":\"00af4ffef1cc9eb1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/MapView.js\":\"29e13b64bd27d96a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/blockTypes.js\":\"fcc1d29f8b25bba2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/codeMirrorExtensions.js\":\"ac57abce01acdcec\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/createOrFindPlace.js\":\"3ddbb8839f992805\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/currentLocation.js\":\"ba54a692449278e2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/dataExtension.js\":\"1ea6ce86e726fec5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/geoContentDecorator.js\":\"db604e53ac218533\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/googlePlacesClient.js\":\"4e12be4bd023cfb6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/index.js\":\"d98cfc965297264b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/locationsPage.js\":\"7d53ff8e384c4f43\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/mapViewport.js\":\"3c38148204b4165c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/pickCurrentLocation.js\":\"2513ab77e0484705\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/placeAutocomplete.js\":\"983462bafdd808d8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/placeNameCollision.js\":\"d95291c2f4367920\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/properties.js\":\"a8491056d9ce52fe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/propertyEditorOverrides.js\":\"789ce78e92588b17\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/query.js\":\"a3e88088ca481dfe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/geo/usePlaceSearch.js\":\"9aa771ada5340bf7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"8bbc042d93091044\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"c0e0dffe99934f8b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"96b03888b5421854\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/config.js\":\"21ff6e53f959497c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/dataExtension.js\":\"7fc05cf0e79b63b9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/facet.js\":\"ae8d4f059254befe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/grouping.js\":\"a3b5c361720fb007\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/index.js\":\"937fac5435c0373e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"1e0411328b5ca445\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/query.js\":\"a900af89d6df94fd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/resolveConfig.js\":\"e35e6f6c4d0ad9f2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"7bb805fe29d5d265\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"dcd9743e9ff0fbbe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/HtmlDocumentContent.js\":\"394b6beae6073d0f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/HtmlFrame.js\":\"41dec7f42dff6069\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/actions.js\":\"28b4a2348de5ee55\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/blockType.js\":\"f7535b993fefb25a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/confirmRunScripts.js\":\"c200a6889069e6af\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/dataExtension.js\":\"0404e5a1b3e0fabe\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/frameAnnotations.js\":\"038a2e8bd4ef525c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/frameDocument.js\":\"1f67d7eb937712fa\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/frameTheme.js\":\"c42e2337237f4750\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/index.js\":\"f88894ce6a122363\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/scriptConsent.js\":\"7eed3f97a3668ec0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/sourceMap.js\":\"c974e751598224ee\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/html-document/useDocumentScripts.js\":\"98cdb8f90ee003f4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/index.js\":\"8fa1a20baea05f12\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/record.js\":\"69b58259deb342bb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/recordStore.js\":\"176209ea4e885c84\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/responsiveness.js\":\"e4d0fa83df1f213b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/schedule.js\":\"3faf483aa8c74378\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/interaction-metrics/sessionContext.js\":\"924d6eb18218d6b2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"866fbaa17218bd4c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"600835ed52a5df8f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/actions.js\":\"27432ac285747f0e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/config.js\":\"43c9150f87a42256\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/dataExtension.js\":\"9d6571c5929e5a87\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/effect.js\":\"9b585a309b99738f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/index.js\":\"91de77984f094ef4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/keyCapture.js\":\"8cd8fd6afeb6c539\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/overrideStore.js\":\"73094f5428bc8014\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"dd7287d896fe7675\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/HeaderItem.js\":\"0847d0b4d1e9c7de\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/LeftSidebar.js\":\"4dc37dfc5b2c3566\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/actions.js\":\"3871c498aaa2a09d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/facet.js\":\"cf401dfa6533c635\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/index.js\":\"30f3f9188baf5853\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/shortcuts.js\":\"cb943432cc3382b5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/left-sidebar/toggleStore.js\":\"f250a89d0fa4b8bc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/merge-blocks/MergePicker.js\":\"d5fcb12b464fcdec\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/merge-blocks/index.js\":\"8ef18d39044287f3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/merge-blocks/mergeAction.js\":\"5552536b25dfa470\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/merge-blocks/strategy.js\":\"e593ce8f89a71357\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/Button.js\":\"e79c900a8d931568\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"83a7ca90154678ed\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/defaultItems.js\":\"ca76f393fd069723\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/facet.js\":\"1f60d27cc564dd77\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-bottom-nav/index.js\":\"092c3d538098b239\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b1beb368e1864179\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/actions.js\":\"6a76e11cd9f261d1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"f1ec453edf5d6a38\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/facet.js\":\"da557285755c7615\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/mobile-keyboard-toolbar/index.js\":\"da29ed69154b71c1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/MoveDestinationPicker.js\":\"9c7477fbc92afe8f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/blockSubtreeMembership.js\":\"69a3f384f4dc340a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/contextMenuItem.js\":\"f5a313fa2eb73f5f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/index.js\":\"3fc03461796997b8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/moveAction.js\":\"9d4efd5f0e8956a7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/moveBlocks.js\":\"cd6d6f100f5de646\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/move-blocks/selectionAfterMove.js\":\"8a61ce25b9fb9029\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/LessonProgress.js\":\"43aeccb837d096c9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/TutorialBanner.js\":\"8f51c805ed00463f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/action.js\":\"266095aae34ef5ad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/bannerDismissal.js\":\"0ab6da3bb2941dae\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/dataExtension.js\":\"ef4c205997dfe427\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/documents/cheatSheet.js\":\"8ac3cb448b7551fa\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/index.js\":\"8b4ae55e911af6ba\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/keys.js\":\"1553c3658359ade1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/landing.js\":\"81c74d860072b525\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/lessons.js\":\"e0749b588704a33b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/outline.js\":\"5db57d7217ac95d2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/schema.js\":\"daa530af5da19729\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/onboarding/seed.js\":\"0752e60e8139a692\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7820957b3097de30\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/analyze.js\":\"257b5806e21d95f1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/diagnosticsSource.js\":\"f6d9c835f2500537\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/index.js\":\"be02ea2a2b298f03\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/load.js\":\"525107d5b8c98408\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/monitorRun.js\":\"b5e7d791ee645c48\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/schedule.js\":\"d9de8a9f1dd2c852\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/series.js\":\"5166b80b58051758\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/store.js\":\"76e1bbef75c7acaa\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/trendAction.js\":\"18afeb1f8287cb55\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/perf-monitor/verdict.js\":\"f5a9186532d35746\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/plain-outliner/clickToEditAction.js\":\"4491f80342da92ad\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/plain-outliner/index.js\":\"1d4da1410862b31f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/plain-outliner/interactions.js\":\"3d7c1e1e1055b442\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"ff3453a8fc64f343\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/MigrationGate.js\":\"1be8a178b81f62e7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/MigrationGateDialog.js\":\"8986bccc31d94b20\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/action.js\":\"797016ee9ad81da4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/index.js\":\"ea561b748a357ca5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/localRunMessage.js\":\"d115f00e0664469c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/plugin.js\":\"939bb4429c635255\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/progressReport.js\":\"bf61184217f5eb84\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/properties-migration/sweepProgress.js\":\"6c82d36ff9893cff\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/FieldRowRenderer.js\":\"a2743c5c47c1cc27\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/ValueRowRenderer.js\":\"f1e12430aaac1eea\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/actions.js\":\"ce3633f1dd45c504\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/autocomplete.js\":\"b65110a4cdc86d60\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/fieldRow.js\":\"8632884a2a8d4ea3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/index.js\":\"707fd2c3fb25734e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/referenceWarning.js\":\"b0cad12ceefccecc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/valueAutocomplete.js\":\"a1ec083db67a445b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/property-rows/valueSchema.js\":\"ce396619a726eb11\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/HeaderItem.js\":\"6caaa6724fcf64ab\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/QuickFind.js\":\"dd9de148ec36daa1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/index.js\":\"c6e90cb7ea937786\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/recents.js\":\"f88193fdd8950e10\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/resultItems.js\":\"373827ef008b1554\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/selection.js\":\"bd737a82c357caa1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/quick-find/toggleStore.js\":\"a37e71158cfa30b2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/HeaderItem.js\":\"b8cbd54f2fcf7748\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a574985aa2716b48\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/grouping.js\":\"fe857112d0699ece\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/index.js\":\"a6ec0bc035d1a44f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/recents/target.js\":\"eff5e85ad85145e0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/codeMirrorExtensions.js\":\"e4e53739a900f155\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/contentPrefill.js\":\"04c2ab9ab5aaf29d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/dataExtension.js\":\"332e01573fc80fe5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/index.js\":\"7b0cde4f9545784f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"ad1cc27ea208bf03\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/invalidation.js\":\"d24ff90d1e63c362\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/localSchema.js\":\"02457c2314081165\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/blockrefs/index.js\":\"dc47503a55b4141e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1f1eb031ff899de8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/index.js\":\"4993261c0e503e63\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/referenceNode.js\":\"38d7e171588d6c53\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/remark-reference-occurrences.js\":\"248313874a03ba36\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"4296ab523b9f6050\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/wikilinks/index.js\":\"13d90c589650b2e6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"248d066d313e4f0b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"44932e3940133a28\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/mergeRetargetProcessor.js\":\"21a107ae2b8be5db\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/parseFence.js\":\"99adfbbf87a65248\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/referenceParser.js\":\"ac8a08520bbbf9dc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/referenceProjection.js\":\"0ce4088b489beed7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/referencesProcessor.js\":\"f8f8333c7ac7d8a3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/renameProcessor.js\":\"cd8d211caea3da5d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/references/spanReplacement.js\":\"9a798995cac378c4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/rich-paste/htmlToOutline.js\":\"a1b59844486cc017\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/rich-paste/index.js\":\"2c1e45f962291b5b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/rich-paste/normalizeClipboardDom.js\":\"10ffec3e2e21626f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/rich-paste/pasteDecision.js\":\"93d4676e04a6dcde\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/action.js\":\"d1f8ab7f9e755a4a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/blockIds.js\":\"9753a7fcee464ed4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/content.js\":\"ca346c470600c24f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/effect.js\":\"5366a113cd829646\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/ids.js\":\"0103508081455810\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/import.js\":\"f3dc4e3d45bec9a7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/index.js\":\"6892aeac392686cc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/plan.js\":\"59b1086e9c8cc367\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/plugin.js\":\"29f80c923973f12c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/promotion.js\":\"711c0f9ee80341c0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/properties.js\":\"5f7e615041816f29\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/references.js\":\"072ef2b22c9a86ac\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/report.js\":\"19af28d254621546\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/roamMemo.js\":\"ee7649733647d993\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/runtime.js\":\"8f9821df7fb82521\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/schemaReconciliation.js\":\"c609e1560eefb19b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/srsMarkers.js\":\"f1bc6a0f6fdcc2fc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/todo.js\":\"a363fd2e8beb72a6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/typeCandidates.js\":\"fbc2354915253ee8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/roam-import/types.js\":\"5024e6e56d44c4b6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/search-health/index.js\":\"9a06ef89611b6028\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/search-health/store.js\":\"7e21e36985ec5dc6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/HeaderItem.js\":\"01c9dd9cd347dea3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"97e7186bebf38bca\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/index.js\":\"6fc7409fe5726876\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/model.js\":\"13ae7f74222df878\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/toggleStore.js\":\"beffdf026b27d223\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/shortcut-help/useKeyInspector.js\":\"c0e7c7c03cd05596\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"60460c9b0b06d90e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/ShellDecorator.js\":\"25a1ee3d3248145c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/actions.js\":\"ec4df68f5267ea48\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/exclusionsFacet.js\":\"5e64b0c7d8f602b9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/index.js\":\"84331d2eadb95af8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/shell.js\":\"90c2f728be7c0f7e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/surface.js\":\"51a7fa9482a132a5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/spatial-navigation/walker.js\":\"fe332fe1a46bea13\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/RescheduleToast.js\":\"e9cc7f009f0462dd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/dataExtension.js\":\"1021146e5c76094f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/index.js\":\"fedaeeefdddd7d6f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/indicator.js\":\"ed68b4de5c63a342\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/moveSrsState.js\":\"3890f5db32b2e811\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"eb645e8beaf431f2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/scheduler.js\":\"95ffcb48b2484771\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/schema.js\":\"d3a2384e9c5fcbbb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"0ac44ca01df54e06\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/srsClipboard.js\":\"bc020a76e733e994\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"670117715831f1d4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0e2b2671d0b47f7d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/DeckPicker.js\":\"ddd5b37e3f3d1119\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/ReviewControls.js\":\"e57e545f8c2de769\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/ReviewDeckRenderer.js\":\"e01be2474ccfffa7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/ReviewSession.js\":\"3d3271033f21e760\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/actions.js\":\"852c0887d61527e7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/archive.js\":\"7c12dde47d7889d0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/dataExtension.js\":\"e77a50805eaed2b0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/deck.js\":\"6cd0e3889a7119a3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/dueQuery.js\":\"0e4ac3ed02dab626\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/gradeDecision.js\":\"33f0bf515c9abac6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/index.js\":\"c8fad69bf295e38c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/keyHints.js\":\"b59d889d2570ca63\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/reviewCardLayout.js\":\"b37cd4f1504d2ec2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/reviewProgress.js\":\"7ab1af68ab0a8bbd\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/schema.js\":\"3886f9af869b5831\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/srs-review/useDueCards.js\":\"2310d21a0a4b2190\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/startup-metrics/index.js\":\"f3a78cf2f4705d9a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/startup-metrics/record.js\":\"2df5902a9fe01c2d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/storage-persistence/index.js\":\"0b7d654ba819717c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/storage-persistence/persistenceStatus.js\":\"5bcaeee9f95f2d76\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/storage-persistence/requestAction.js\":\"f83429590e34cbd4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/supertags/TypeChipsDecorator.js\":\"9f7ee282e979fe43\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/supertags/codeMirrorExtensions.js\":\"e85b9b864256b4c2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/supertags/index.js\":\"d648dc6010e309ea\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/supertags/typeAutocomplete.js\":\"bb62500967f1cd0e\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"cac987cec41461f1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/actions.js\":\"23ce8fd62bbbda85\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/anchor.js\":\"9d97541cf55c0838\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/events.js\":\"b4d404d0f1d05d1f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/gestureActions.js\":\"3d8517dbfbc39735\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/index.js\":\"a4c46ba055a8454a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"5ed468f8ab1a8d55\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/sync-metrics/collect.js\":\"6ef33a7701f1c539\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/sync-metrics/index.js\":\"8e227370362a590f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/sync-metrics/record.js\":\"c1d1810fc7271c9f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/RejectionDialog.js\":\"b9302ccf80840b01\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/SystemStatusHeaderItem.js\":\"670fb69b1c98a3d2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/index.js\":\"2ad56bd8def20e64\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/model.js\":\"8f8aa6e4928450c5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/queueCounts.js\":\"004b46c84cbf7ff9\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/rejectedHelpers.js\":\"b7432981c3888c3a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/rematerializeAction.js\":\"daed3b45f274b085\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/system-status/useHysteresis.js\":\"555adab1c89b6579\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/ColumnHeaders.js\":\"65820c966e16f415\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/QueryUi.js\":\"97ee5e41a21ec4da\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/TableLayout.js\":\"84a875469bcde671\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/actions.js\":\"f7e6d5f196e855ff\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/cellEdits.js\":\"ec5eecb7ba279c6c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/childrenViews.js\":\"8790c1b6fe718cda\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/columns.js\":\"88977580d513a7bb\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/controller.js\":\"ee8d469ac0374ec3\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/convert.js\":\"b5f25c947fd9c307\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/dataExtension.js\":\"7a478ffc0899c98a\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/index.js\":\"ef75b3f29d9ca0a1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/keys.js\":\"ea831605d40e6507\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/model.js\":\"d99ec0856a44e955\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/QueryText.js\":\"6b0a836a21da4ac2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/backfill.js\":\"1d85de3d184877c5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/completion.js\":\"bf96d2502093b24f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/format.js\":\"a3c7b2682237dbe7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/parse.js\":\"bd463c3bf9f61e78\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/queryValue.js\":\"a632d61c75f80e00\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/registrations.js\":\"290e27fb2585e566\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/query/source.js\":\"4a5fcd891fdadfcc\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/registry.js\":\"16f6171426119b0d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/rowGutter.js\":\"15de98eb83546a31\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/rowVerbs.js\":\"a345cdc4c5023052\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/schema.js\":\"07fd765719bb645d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/tables/sort.js\":\"440f67dfaab88391\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/theme-toggle/effect.js\":\"14db751a5f6ed728\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/theme-toggle/index.js\":\"240f84d0a63a9d04\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/theme-toggle/theme.js\":\"005eee104aef0925\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/todo/actions.js\":\"b73752873a0a8ad6\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/todo/dataExtension.js\":\"6fd7bdc557093f6c\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/todo/index.js\":\"604374e43bdf7e31\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/todo/schema.js\":\"c797a6af0878e6ce\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/TouchSelectionLayer.js\":\"7447a5ac608ea246\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/actions.js\":\"272ade0e766fb8a4\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/defaultItems.js\":\"35ed06c197d0c69d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/facet.js\":\"5b7ddcdf0c5e8ca0\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/holdRecognizer.js\":\"a3aa3dd00b406b30\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/touch-selection/index.js\":\"e5c0b4c6f3ca91b2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/update-indicator/UpdateIndicator.js\":\"7b413d2b7ae2d419\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/update-indicator/index.js\":\"4ef987d925319b98\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/update-indicator/loadTimes.js\":\"883e7c03e3b6ec0f\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/VideoNotesRenderer.js\":\"981c81b561ff8c60\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/VideoPlayerRenderer.js\":\"37b51f848baf71e1\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/VideoTimeStamp.js\":\"214ae70ddb4c3e75\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/actions.js\":\"30f050daf24b6983\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/index.js\":\"31a3e1e0ec9a82ac\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/markdown.js\":\"ff942b78114c1f2d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/notes.js\":\"6fe3ad048586ec79\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/registry.js\":\"133daff19acee5f2\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/remark-timestamps.js\":\"7a70ebcda71a08d8\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/video-player/view.js\":\"cd8f548777af7f0b\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-link-hints/LinkHints.js\":\"9af63faee3d4f140\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-link-hints/index.js\":\"3518e32bd95f6032\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-link-hints/model.js\":\"72826514f3514f3d\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-link-hints/settings.js\":\"adc9e352914ff6a5\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-normal-mode/actions.js\":\"86cce41d9cc62858\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-normal-mode/index.js\":\"da68814b4ac75e58\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/vim-normal-mode/interactions.js\":\"9741e79f3b4643e7\",\"/knowledge-medium/pr-preview/pr-724/src/plugins/workspace-header/index.js\":\"f5b6a4bc66f40331\",\"/knowledge-medium/pr-preview/pr-724/src/registerServiceWorker.js\":\"a7684b69a570bff2\",\"/knowledge-medium/pr-preview/pr-724/src/requestPersistentStorage.js\":\"47a2e5fd567c3bb2\",\"/knowledge-medium/pr-preview/pr-724/src/services/authRequestDeadline.js\":\"9926eea7f9c613c8\",\"/knowledge-medium/pr-preview/pr-724/src/services/authStorage.js\":\"cd9687682fc517a7\",\"/knowledge-medium/pr-preview/pr-724/src/services/powersync.js\":\"641293ea26bbc160\",\"/knowledge-medium/pr-preview/pr-724/src/services/supabase.js\":\"1b0a197754285f80\",\"/knowledge-medium/pr-preview/pr-724/src/services/uploadErrorClassifier.js\":\"e1104ed2ab291aa6\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/ActiveContexts.js\":\"11b5c0435c5712be\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/HotkeyReconciler.js\":\"8f543168a83ba8bf\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/WipeLocalDataDialog.js\":\"97234090ce3e7805\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/actionDispatch.js\":\"5be7f30ebd189bbc\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/actionKeyHints.js\":\"020931bd9c7da039\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/actionRefItems.js\":\"02cba647862bd165\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/applyKeybindingOverrides.js\":\"e2c411686e3dc909\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/blockActions.js\":\"8bbdc022172e3ce4\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/blockMergeGesture.js\":\"1cdc96da73a5a6a8\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/canonicalizeChord.js\":\"5955c0e7ea12cece\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/defaultContexts.js\":\"9115e18ce88494d8\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/defaultShortcuts.js\":\"b558a783e9df8c29\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/effectiveActions.js\":\"a3b6d5ecfc0bf1c7\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/formatChord.js\":\"0d3476667660de86\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/gestureAction.js\":\"9115b6d21ba9265f\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/gestureBinding.js\":\"b2425735afdb20b0\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/holdRegistry.js\":\"e6db090822667fbf\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/keybindingConflicts.js\":\"8960b44f8e17ef5c\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/keybindingOverrides.js\":\"6b2c74aa4b36e4a7\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/pointerAction.js\":\"7fe0ae4ebcdc9ca4\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/resolve.js\":\"8ae7674012dd681c\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/runAction.js\":\"b712d028fc846ae1\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/sequenceMatcher.js\":\"d9fdffd7133a3000\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/types.js\":\"8f7b8d24c03be1e1\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/useActionContext.js\":\"ff5b937a2ddcb8ab\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/useActionDiscovery.js\":\"426ef197109ece02\",\"/knowledge-medium/pr-preview/pr-724/src/shortcuts/utils.js\":\"afd4c4fd637de418\",\"/knowledge-medium/pr-preview/pr-724/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/pr-preview/pr-724/src/sw/bootStore.js\":\"ed59be68b2a5dde7\",\"/knowledge-medium/pr-preview/pr-724/src/sw/previewDatabases.js\":\"fbd395ab03a68770\",\"/knowledge-medium/pr-preview/pr-724/src/sync/byteTransform.js\":\"11814ce7fbde5fdf\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/attachmentCleaner.js\":\"a0446f1d33b4c784\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/attachmentParts.js\":\"8f91adc8af3815ea\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/bundleParts.js\":\"b1c87aaf10b5b787\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/bundleRecord.js\":\"3fe43cee4efd7d03\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/manifest.js\":\"d9c9a7ef9793362e\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/takeBundle.js\":\"42df33d460f508e8\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/bundle/verifyBundle.js\":\"2eeb595fae0dc639\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/cleaningStage.js\":\"dae959fd4c0ce91e\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/conversionKey.js\":\"18758227349f6c07\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/conversionServer.js\":\"2fd7df8666fe7cd9\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/flip.js\":\"4ea4a3a748611da5\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/flipAttempts.js\":\"27d064fb5cc1c246\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/pages.js\":\"008036d05bf5c762\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/preflight.js\":\"8f4ca3f29f28b554\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/reseal.js\":\"20f98efa18fe8c74\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/runConversion.js\":\"8c788fda131ed0ce\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/runLock.js\":\"ceb1aada4312afb4\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/sealing.js\":\"b6e5edd3b79772cf\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/sealingStage.js\":\"352b2e13a23cf79d\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/stage.js\":\"21dc072876bab5d0\",\"/knowledge-medium/pr-preview/pr-724/src/sync/conversion/verifyReseal.js\":\"f2fa78aa54eb8af6\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/aad.js\":\"628b5df3f5b35078\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/aead.js\":\"d67ffaeb91fa6430\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/base32.js\":\"118c28949a912464\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/base64url.js\":\"388a387325f3fb57\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/binaryEnvelope.js\":\"973898050224fce4\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/byteAead.js\":\"bf5931b0897a7e77\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/canary.js\":\"ea440f2c75e9a22d\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/contentHash.js\":\"abed6d69210b5b07\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/contentKey.js\":\"a9d4a53656a27d17\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/derivedIdNamespace.js\":\"90596760798fae97\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/envelope.js\":\"959d318a12ddeb80\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/hex.js\":\"2c7352d59fcea46c\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/sha256Hex.js\":\"cb38f8ac2175eb67\",\"/knowledge-medium/pr-preview/pr-724/src/sync/crypto/workspaceKey.js\":\"5bd240570268a8f9\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/conversionState.js\":\"4a9e77443a3b9a99\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/flows/createEncryptedWorkspace.js\":\"446a1c47a2137e26\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/flows/pastedKey.js\":\"f2d8737153a290e6\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"70e5ccb3c5d0a2db\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/flows/upgradeWorkspacePin.js\":\"d1cae43c21064d6c\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/keyStore.js\":\"5804ba25a7b045b1\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/mintWorkspaceKey.js\":\"73f9a9a660e8058b\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/modePin.js\":\"1b823623146ddaed\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/openWorkspaceKeys.js\":\"06bb357f695ab281\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/resolveWorkspaceEntry.js\":\"dcc58a732430ffb6\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/resolver.js\":\"afde4f3308193871\",\"/knowledge-medium/pr-preview/pr-724/src/sync/keys/workspaceAccess.js\":\"d7a7be93dc711424\",\"/knowledge-medium/pr-preview/pr-724/src/sync/transform.js\":\"384fe818a7102986\",\"/knowledge-medium/pr-preview/pr-724/src/themeBootDefaults.js\":\"fca9692184b101b0\",\"/knowledge-medium/pr-preview/pr-724/src/types.js\":\"87b08f38375d5bed\",\"/knowledge-medium/pr-preview/pr-724/src/utils/ClientLocalSettings.js\":\"6e4f4f7ea9be86bc\",\"/knowledge-medium/pr-preview/pr-724/src/utils/abortableSleep.js\":\"d2ce0c26c92287e5\",\"/knowledge-medium/pr-preview/pr-724/src/utils/array.js\":\"596778e7b7716c64\",\"/knowledge-medium/pr-preview/pr-724/src/utils/backlinkAutocomplete.js\":\"5a68c0b13ff0ab3e\",\"/knowledge-medium/pr-preview/pr-724/src/utils/blockCrumbs.js\":\"5be3e0348f896b2d\",\"/knowledge-medium/pr-preview/pr-724/src/utils/blockrefAutocomplete.js\":\"531082d292c421dc\",\"/knowledge-medium/pr-preview/pr-724/src/utils/cadencedIdleJob.js\":\"19ac46205656264e\",\"/knowledge-medium/pr-preview/pr-724/src/utils/callbackSet.js\":\"7c8f23215c8342bc\",\"/knowledge-medium/pr-preview/pr-724/src/utils/clientId.js\":\"1d0d5f687061ead1\",\"/knowledge-medium/pr-preview/pr-724/src/utils/codemirror.js\":\"9cd49dfd3c8631ba\",\"/knowledge-medium/pr-preview/pr-724/src/utils/codemirrorCompletion.js\":\"5093a767c0b9db6b\",\"/knowledge-medium/pr-preview/pr-724/src/utils/copy.js\":\"1b5bbb3b1cbe904c\",\"/knowledge-medium/pr-preview/pr-724/src/utils/crc32.js\":\"6fbad0ddba16659a\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dailyPage.js\":\"401aefca14417724\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dbForensics.js\":\"6de5aacf49d6f081\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dbForensicsHooks.js\":\"81e23db1c50d5de9\",\"/knowledge-medium/pr-preview/pr-724/src/utils/deleteBlockThroughUi.js\":\"2169e6e990377e6f\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dialogs.js\":\"448a347184090f56\",\"/knowledge-medium/pr-preview/pr-724/src/utils/dom.js\":\"46ca38fcbf9219ff\",\"/knowledge-medium/pr-preview/pr-724/src/utils/downloadBlob.js\":\"93ca0032077dd280\",\"/knowledge-medium/pr-preview/pr-724/src/utils/drawnWalk.js\":\"359eea8a03249566\",\"/knowledge-medium/pr-preview/pr-724/src/utils/exportSqliteDb.js\":\"729e34610ca8a65b\",\"/knowledge-medium/pr-preview/pr-724/src/utils/fileSystemAccess.js\":\"2389166795b977d9\",\"/knowledge-medium/pr-preview/pr-724/src/utils/flipSlide.js\":\"4a0b316c777986c6\",\"/knowledge-medium/pr-preview/pr-724/src/utils/fnv1a.js\":\"4543bddfc3c2e552\",\"/knowledge-medium/pr-preview/pr-724/src/utils/formatBytes.js\":\"4607cabc82b35894\",\"/knowledge-medium/pr-preview/pr-724/src/utils/fuzzyRank.js\":\"886cf321ce767883\",\"/knowledge-medium/pr-preview/pr-724/src/utils/idbKeyedStore.js\":\"e37714d5d4d48c40\",\"/knowledge-medium/pr-preview/pr-724/src/utils/idleCallbackPolyfill.js\":\"8afe7eb3c2bb7211\",\"/knowledge-medium/pr-preview/pr-724/src/utils/keyboardAwareScroll.js\":\"d3e1c4793f30f40e\",\"/knowledge-medium/pr-preview/pr-724/src/utils/keyboardViewport.js\":\"c79f7514dc7ad5ee\",\"/knowledge-medium/pr-preview/pr-724/src/utils/lastWorkspace.js\":\"26a13502c130149f\",\"/knowledge-medium/pr-preview/pr-724/src/utils/layoutColumns.js\":\"d120be4ac3837652\",\"/knowledge-medium/pr-preview/pr-724/src/utils/layoutSessionDom.js\":\"4ed17937f41c7ef3\",\"/knowledge-medium/pr-preview/pr-724/src/utils/layoutSessionId.js\":\"1f163d1571b5c53d\",\"/knowledge-medium/pr-preview/pr-724/src/utils/linkClickGestures.js\":\"ed71df043e5f21cd\",\"/knowledge-medium/pr-preview/pr-724/src/utils/linkTargetAutocomplete.js\":\"93f8b9cdf7ef8cd1\",\"/knowledge-medium/pr-preview/pr-724/src/utils/localDbCorruption.js\":\"53d70b0189af76c4\",\"/knowledge-medium/pr-preview/pr-724/src/utils/localDbRecovery.js\":\"e6e552d4f7bdd202\",\"/knowledge-medium/pr-preview/pr-724/src/utils/markdownParser.js\":\"57ba8e9d66cc3180\",\"/knowledge-medium/pr-preview/pr-724/src/utils/memoize.js\":\"86b16c53bcdf2731\",\"/knowledge-medium/pr-preview/pr-724/src/utils/nameFieldCommit.js\":\"53132e2daf833121\",\"/knowledge-medium/pr-preview/pr-724/src/utils/nameList.js\":\"8c5a3b2a22338df4\",\"/knowledge-medium/pr-preview/pr-724/src/utils/navigation.js\":\"3f2ea92675dd2a09\",\"/knowledge-medium/pr-preview/pr-724/src/utils/omnilinerNamespace.js\":\"2cb17512de715a0c\",\"/knowledge-medium/pr-preview/pr-724/src/utils/opfsPageScan.js\":\"e0b33417ab91e6ca\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelClearance.js\":\"8ea96a69cba0fdf5\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelHistory.js\":\"8b81d7523820cd9d\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelLanes.js\":\"a10c50c59a94a329\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelLayoutProjection.js\":\"effe729a29a25311\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelScrollAnchor.js\":\"4263c09cbf4b192f\",\"/knowledge-medium/pr-preview/pr-724/src/utils/panelUrlFlags.js\":\"6b2d8c445e0c9810\",\"/knowledge-medium/pr-preview/pr-724/src/utils/platform.js\":\"9affe7ca0f5bb7ea\",\"/knowledge-medium/pr-preview/pr-724/src/utils/pluralize.js\":\"0e0d92bf454aefce\",\"/knowledge-medium/pr-preview/pr-724/src/utils/propertyCreation.js\":\"d2ed10f66338aef2\",\"/knowledge-medium/pr-preview/pr-724/src/utils/propertyNavigation.js\":\"bf7d7b142cbc706e\",\"/knowledge-medium/pr-preview/pr-724/src/utils/propertyValueContext.js\":\"da1893b7b40af2e9\",\"/knowledge-medium/pr-preview/pr-724/src/utils/react.js\":\"7c2b8c18b5e9caa4\",\"/knowledge-medium/pr-preview/pr-724/src/utils/relativeDate.js\":\"fd0489db2b292be3\",\"/knowledge-medium/pr-preview/pr-724/src/utils/relativeTime.js\":\"f6cdde0b9648310e\",\"/knowledge-medium/pr-preview/pr-724/src/utils/renderScope.js\":\"28d3839120a92b75\",\"/knowledge-medium/pr-preview/pr-724/src/utils/resolvedThenable.js\":\"c809be06cb770b70\",\"/knowledge-medium/pr-preview/pr-724/src/utils/routing.js\":\"056b80cb074f4435\",\"/knowledge-medium/pr-preview/pr-724/src/utils/safeMode.js\":\"ee7b0649237d029f\",\"/knowledge-medium/pr-preview/pr-724/src/utils/scheduleIdle.js\":\"e2dd9bd76d72cbe6\",\"/knowledge-medium/pr-preview/pr-724/src/utils/screenWakeLock.js\":\"0b296eb1bd931823\",\"/knowledge-medium/pr-preview/pr-724/src/utils/selection.js\":\"2a0c0ad6477b17f7\",\"/knowledge-medium/pr-preview/pr-724/src/utils/softKeyboardGrab.js\":\"06728052b3a115d7\",\"/knowledge-medium/pr-preview/pr-724/src/utils/startFirstLine.js\":\"a6bb881ee6021ea9\",\"/knowledge-medium/pr-preview/pr-724/src/utils/startupTimeline.js\":\"5c8fc50062d393e6\",\"/knowledge-medium/pr-preview/pr-724/src/utils/state.js\":\"8cb7e901847b9309\",\"/knowledge-medium/pr-preview/pr-724/src/utils/string.js\":\"5be1a1d1716565af\",\"/knowledge-medium/pr-preview/pr-724/src/utils/surfaceZoom.js\":\"4733bf57f30f1870\",\"/knowledge-medium/pr-preview/pr-724/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/pr-preview/pr-724/src/utils/time.js\":\"df3dced390ca99de\",\"/knowledge-medium/pr-preview/pr-724/src/utils/toast.js\":\"fd12b5933e17d9e8\",\"/knowledge-medium/pr-preview/pr-724/src/utils/toggleStore.js\":\"4f919928b8664f28\",\"/knowledge-medium/pr-preview/pr-724/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/pr-preview/pr-724/src/utils/untilStopped.js\":\"6720691fb276c4f0\",\"/knowledge-medium/pr-preview/pr-724/src/utils/userActivity.js\":\"0f27476b8d712989\",\"/knowledge-medium/pr-preview/pr-724/src/utils/viewTransition.js\":\"b7a7cef4b7dcfc6e\",\"/knowledge-medium/pr-preview/pr-724/src/utils/viewport.js\":\"08128a1c2bc748c0\",\"/knowledge-medium/pr-preview/pr-724/src/utils/webLock.js\":\"dee7f33975bc0cf6\",\"/knowledge-medium/pr-preview/pr-724/src/utils/workspaceRecovery.js\":\"faf2151ffbf8d1b5\",\"/knowledge-medium/pr-preview/pr-724/src/utils/workspaceSnapshotStore.js\":\"9035d2d8b5960b08\",\"/knowledge-medium/pr-preview/pr-724/src/utils/zipArchive.js\":\"cfcc0215b00924ff\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-compiler-runtime.js\":\"c0588c7bad47a8ae\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-client.js\":\"1c168588f2605f70\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-server-edge.js\":\"f77fa0f808c2cba9\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-server.js\":\"2feb88158bbc30dd\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-static-edge.js\":\"343ef21358fa035c\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-static.js\":\"4543094f31961e0d\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom-test-utils.js\":\"c3851c62bd394b27\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-dom.js\":\"864f5fba677d17a7\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react-jsx-runtime.js\":\"d55884ff43da8a43\",\"/knowledge-medium/pr-preview/pr-724/src/vendor/react.js\":\"09ae57c1491e3778\",\"/knowledge-medium/pr-preview/pr-724/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/pr-preview/pr-724/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/pr-preview/pr-724/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

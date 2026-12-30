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
		buildId: "1c1dc439def5-7c3383d4",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"db35a284e9905bae\",\"/knowledge-medium/index.html\":\"db35a284e9905bae\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CyUloIzo.js\":\"3e89c23133c2a918\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"03c091a3b41f9770\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DUL7LOyN.js\":\"d7b342bbb6574052\",\"/knowledge-medium/chunks/FacadeVFS-BvWDbuFT.js\":\"fa4b81483cdc31c7\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DdSXmHNL.js\":\"2aab642ec1c41736\",\"/knowledge-medium/chunks/MemoryVFS-CJ0IFVrM.js\":\"13fd115ef10007b2\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DWITIPH4.js\":\"4e3ea76729beea9a\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-D16__RWD.js\":\"b5d5cba72b493715\",\"/knowledge-medium/chunks/Preview-llbkPVzn.js\":\"38b3604d5fc5fa91\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-Cj9Ibq0z.js\":\"f2a805e3ab034c9a\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BwH3WNsw.js\":\"65b132015d517ee2\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BRnyseJw.js\":\"624b556ec9787243\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-lxkcQ_E0.js\":\"1038830a5e9e8990\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-05Al92sk.js\":\"8c20f36f9169b04c\",\"/knowledge-medium/chunks/react-B8MzHVVC.js\":\"4e704bee02cf7e42\",\"/knowledge-medium/chunks/react-BNlJL7ir.js\":\"64a442c063e90e0f\",\"/knowledge-medium/chunks/react-BoiIag4z.js\":\"8ef6b91cd1d86fcf\",\"/knowledge-medium/chunks/react-CHh-sWV1.js\":\"787552a867f85dcd\",\"/knowledge-medium/chunks/react-CRxsoFwD.js\":\"9ad0f460e41ec5c7\",\"/knowledge-medium/chunks/react-DbsS6ZRT.js\":\"df8c3fcdb312a99b\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CU6Fa5nE.js\":\"b1a5637e80cc0150\",\"/knowledge-medium/chunks/react-dom-server.browser.production-e0XxqHQR.js\":\"ced7ca70baf02263\",\"/knowledge-medium/chunks/react-dom-server.edge.production-IvlZGOGR.js\":\"358ecf42f62be705\",\"/knowledge-medium/chunks/react-z-JkEGYZ.js\":\"6a7c2e8bb554f416\",\"/knowledge-medium/chunks/server.browser-U-7hGkm_.js\":\"72c5b613c61c4592\",\"/knowledge-medium/chunks/textarea-DZ5aZ1w1.js\":\"ff214679178692f1\",\"/knowledge-medium/chunks/ui-D23SBFtI.js\":\"ed96db715eac4dc9\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"8d74c1e59356e282\",\"/knowledge-medium/src/appUpdate.js\":\"7a040ba17bfbcbac\",\"/knowledge-medium/src/appVersion.js\":\"3171d40c751e0fa9\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"3a78c6473dd11cd1\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5585607ffdeda9c9\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"a32bb4c911def462\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"2bbaeaefc9c7e29e\",\"/knowledge-medium/src/components/BlockComponent.js\":\"71a31cf1b8c6199a\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"01a7ffa6add805b8\",\"/knowledge-medium/src/components/BlockEditor.js\":\"c871710b8c17de18\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"fe0454d1d59e73ce\",\"/knowledge-medium/src/components/BlockProperties.js\":\"cfa50d7cfb8a7e79\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"8cdb01d1e2b4fe1d\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"6b39dfab9155a9ff\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"13dcbe24bdd681ed\",\"/knowledge-medium/src/components/DividerHandle.js\":\"0254b7bd68488b69\",\"/knowledge-medium/src/components/DraftEditor.js\":\"c0252ab6221a1e88\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"45ce398f6fbdb49d\",\"/knowledge-medium/src/components/GutterPill.js\":\"1a6a0e56c4a2e4cf\",\"/knowledge-medium/src/components/Header.js\":\"3e809675264867ce\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"07833e1acf0c5945\",\"/knowledge-medium/src/components/Login.js\":\"15b9fbc128d49ab0\",\"/knowledge-medium/src/components/SourceReview.js\":\"3de730643cdd076e\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"a0bc10b3af0679df\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"852d09c9807e9f69\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"7e192d34933809c8\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"bc62c74c7929aeef\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8651fecc4e72b66f\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"ecdc2188cc637afb\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"9edb5a214e6921e7\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"569e870c01ca726a\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"b9fcbb8dba7cf8a0\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"94117e17846ca4bd\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"cbf156ee577182c0\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"f8a59b55d5ad861c\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"3c7aea33cb81153b\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"74c10021d07d6550\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"305a4983aec15a9e\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"d3a10f40bd44a7a1\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"b96f28e47704ea8e\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"8ff4fdc1699d60b4\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"02bf9338059c490f\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"e55b408f54db69ac\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"6f756830573c0971\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"9136a4f1a4e43c93\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"905cab446255efe0\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"0b9807dca255b786\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"68e86b0cd637eaa6\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"f4865a41e7115d8f\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"84fb29df53d43ba7\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"695957b93550a028\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"5b870056b63193ab\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"7b7e5af436b1551d\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"cf606b79b6a4758b\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"5628db9ad40c9a0f\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"b8d6a840556730ab\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"2b1efd4061d56622\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"2ec8ac5b30635677\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"83aa287c2a006b27\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"f912ad11ca6b065a\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"492077061c338aa2\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"2b3c3bb0520422c2\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"4acbba6a2dd78a3a\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"c493bb2eddac5f61\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"f45c9e69a9605069\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"b3890a1b699c849d\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"ad4332ca562c317c\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"25347f47aac71fcf\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"8831e0770514f3c5\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"93be3bb22d2622e8\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"60a97b9237d90ed3\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"b46772ce6ed15147\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"5df6ee890d422cc2\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"10fb9bf7dd541ac6\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"da1c9bef74b3cabf\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ac1eda6e6fdc6d51\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"402bb7599873dbe2\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"822cb362c8c90e76\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"771d74a8a8d82447\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"e1b5d0c480bf8ed8\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"5ce99aa381bfe60b\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"f778e4999288d06d\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"45a9c18e38abf1d7\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"da2518fc61c00eca\",\"/knowledge-medium/src/components/ui/button.js\":\"e8ae82095e5a5737\",\"/knowledge-medium/src/components/ui/card.js\":\"0bfd0a696e8d932e\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"09938bbfc72df9d8\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"6499f3b5abd1a6ab\",\"/knowledge-medium/src/components/ui/command.js\":\"7bfdbc30353239b6\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"5081dd49555927ed\",\"/knowledge-medium/src/components/ui/dialog.js\":\"421a8fa87a56c687\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"dd899cb793bee9fb\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"ec2872a195a47725\",\"/knowledge-medium/src/components/ui/index.js\":\"eb277c47c9789a6b\",\"/knowledge-medium/src/components/ui/input.js\":\"8df5509ca07daf74\",\"/knowledge-medium/src/components/ui/kbd.js\":\"4b468457fe3a0df4\",\"/knowledge-medium/src/components/ui/label.js\":\"7aa47fd6807d8348\",\"/knowledge-medium/src/components/ui/textarea.js\":\"a81954e928f3acff\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"68a7e6dba2101c0d\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"5dc264bc3acbe78d\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"a0c62d6ba19d3e5b\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"3adabe15f1ab2c79\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"3fcf1376b21e2689\",\"/knowledge-medium/src/components/util/error.js\":\"b85e603ebf5f76db\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"fa63c6235a2d5a9f\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"db1a37091a2589ee\",\"/knowledge-medium/src/components/util/suspense.js\":\"d3460c63c2b7ef55\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"61b0b5d3ca3d30d9\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"f85480fe211e8c8e\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"c5d917bed1965d20\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"1c4ed18c137d9071\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"c4bc0669a3a2f829\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f5fc72c4ec8a5ab7\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"be7e06bb0b8056f0\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"988ad92f2f0530c7\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"12b88cd768bb29e4\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"b89d157293af7e93\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"b0981b3e6d1b1997\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"2fd17fa5d853ece9\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"8b44dc190eec27fe\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"e32d7bae51ceabd3\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"126647ab195a735e\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"60c2c61b0568e1c6\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"8449c836fe07a154\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"91044404e36f39e5\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"7d82216aa32874e7\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"162632faedbc36df\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"8c85e4cf15107e02\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"67e5cf3532ee03ef\",\"/knowledge-medium/src/context/block.js\":\"a5c668c11871c966\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"d38107a800feecf2\",\"/knowledge-medium/src/context/panelControls.js\":\"f84ed70451041854\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"f083cb057034d3ed\",\"/knowledge-medium/src/context/repo.js\":\"18b0d7c2a3664cf5\",\"/knowledge-medium/src/data/aliasClaim.js\":\"43e4c185258798e1\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"5ca742e357ddc496\",\"/knowledge-medium/src/data/api/blockData.js\":\"38184e40dfef86e4\",\"/knowledge-medium/src/data/api/blockType.js\":\"2604456a72c1a33e\",\"/knowledge-medium/src/data/api/changeScope.js\":\"ea800956b399feb0\",\"/knowledge-medium/src/data/api/codecs.js\":\"d568468bd162e673\",\"/knowledge-medium/src/data/api/derivedData.js\":\"ad6e2f92e004e059\",\"/knowledge-medium/src/data/api/errors.js\":\"b25076c66ffdc6d8\",\"/knowledge-medium/src/data/api/events.js\":\"7f1813a47699a984\",\"/knowledge-medium/src/data/api/handle.js\":\"b821c8ddb4bfd271\",\"/knowledge-medium/src/data/api/index.js\":\"bef9f768c8746062\",\"/knowledge-medium/src/data/api/mutator.js\":\"6d43211b2d351888\",\"/knowledge-medium/src/data/api/processor.js\":\"e7605792954e651a\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"49ba21fc358eadaa\",\"/knowledge-medium/src/data/api/query.js\":\"b4726a60b24d6ea4\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"099e7f8bd4611f87\",\"/knowledge-medium/src/data/api/schema.js\":\"b821c8ddb4bfd271\",\"/knowledge-medium/src/data/api/tx.js\":\"b821c8ddb4bfd271\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"8de78b77a50e746b\",\"/knowledge-medium/src/data/api/user.js\":\"bb74d0b8c4d8e197\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"d63d2e21524edb61\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"71a86cae1329da99\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"bc7069e3eb011ab0\",\"/knowledge-medium/src/data/block.js\":\"11d184584a7702db\",\"/knowledge-medium/src/data/blockCache.js\":\"2a4ff93ffd1a9e91\",\"/knowledge-medium/src/data/blockId.js\":\"0b7b594526a6ff9a\",\"/knowledge-medium/src/data/blockLiveness.js\":\"faa8cc14771b8915\",\"/knowledge-medium/src/data/blockMerge.js\":\"875e5efc7eaea492\",\"/knowledge-medium/src/data/blockSchema.js\":\"b634017b98263e0b\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"04dc928ec2128552\",\"/knowledge-medium/src/data/blockTypes.js\":\"45f6476ae940dd02\",\"/knowledge-medium/src/data/childrenView.js\":\"6c66d1a5d7eba51f\",\"/knowledge-medium/src/data/clientContext.js\":\"7565fe199130d69f\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"aec36b6d7aa461b4\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"6212299ba0c3ab03\",\"/knowledge-medium/src/data/derivedIds.js\":\"86ee42165d4e011e\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"817dee3ffbbdd4a8\",\"/knowledge-medium/src/data/facetBridge.js\":\"d332425aa56a202f\",\"/knowledge-medium/src/data/facets.js\":\"d1266df110fd3818\",\"/knowledge-medium/src/data/globalState.js\":\"234fd27a1b55ab0f\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"ed6c9dba4adc1e93\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"fe02609766d45c3a\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"0198a118d1f1ea12\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"412b99a44a906c60\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"e5fb8625293c6f27\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"8174e15f0481d3e1\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"eacab49f131c0c67\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"89ca35ebb57e78da\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"22f3c87bf0377647\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"d4efe47a08a5afcc\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"7188b80b3691f159\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"b40ed581625f7de0\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"eda59f567659ee9f\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"5f349907720c7aee\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"d99afc0405ccc6f2\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"5f1dcad1f0242d0b\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"29f2e9b85ab421fd\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"f3653f9143f72d74\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"7e0fb7a9c961a48c\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"1fef03e45d959684\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"4a8c26fd14b33a94\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"d40f1e31a7d8533f\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"6753ff190a8fb18e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"5703bd5be5c0c36c\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"c193bde59609bd87\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"f92e9cb4beaabc4f\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"421039f55b0d1b4d\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"3e08ad913ecb5eee\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"3f3c88a5ab588c77\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"dab24a4bfcf6c6e3\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"bfd94f946d62e893\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"07a7d7d01ef9665f\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"63e004f7b41aef31\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"ae703b732a3e7e9c\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"c1e21ecd0589c9a5\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"bc9bff984faaf958\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"a5eacd29b2a22878\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"09ec6309e04bba5a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"25b29d674398a9d5\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"c6f2e7ed76a9ab6d\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"a1a76604dfbda63d\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1687b0a8c34cb735\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"8e91b801fe2d44ca\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"91da697f94ceaba4\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"2260734512bfe7e2\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"c7219b456f35695f\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"c678da66ed86b37a\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"4e2f50d410af6e2e\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"99a35c34992f768a\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"cca8721a39178480\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"a51398767328b9f2\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"62307b0608ce7aad\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"fdba0ed18c60c8a9\",\"/knowledge-medium/src/data/invalidation.js\":\"37fc710496665505\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"6b69129bdfe245b3\",\"/knowledge-medium/src/data/kernelPage.js\":\"f91ef622b1c5ee8f\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"41793e59516b7179\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"c408b89e3edd6eef\",\"/knowledge-medium/src/data/localDbStorage.js\":\"b21f3ebc0110ed77\",\"/knowledge-medium/src/data/localDbVfs.js\":\"79778620deeb6028\",\"/knowledge-medium/src/data/localSchema.js\":\"d86aa42730217012\",\"/knowledge-medium/src/data/maintenance.js\":\"0b8252f06a7d871a\",\"/knowledge-medium/src/data/mergeProperties.js\":\"2dcf597fcfe9bd75\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"313d16dbe33b2c48\",\"/knowledge-medium/src/data/migrationsPage.js\":\"3a552826b2f7ab5d\",\"/knowledge-medium/src/data/mutators.js\":\"88152c986bb56d89\",\"/knowledge-medium/src/data/openEditorState.js\":\"0811107dcbb341a1\",\"/knowledge-medium/src/data/orderKey.js\":\"68652902795b27e6\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"7a1802185e0261c1\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d1f20be5b83f6c3c\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"39a0acfa7e0392ee\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"5f78b3d00caf6877\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"acc80c93868bbc40\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"85c5ae43b14fdcff\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"5850b7fd2092dbbb\",\"/knowledge-medium/src/data/properties.js\":\"ffd70d589824d38c\",\"/knowledge-medium/src/data/propertiesPage.js\":\"7f38a99c3229e380\",\"/knowledge-medium/src/data/propertyChildren.js\":\"6076329cb86f4251\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"69800b149d9abc25\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"96c0d5a5f5c60841\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"3db5377e31223af8\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"db1c2929a53b14c9\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"fdedbd68d244027f\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"777961aa6a86d1f6\",\"/knowledge-medium/src/data/propertySeeds.js\":\"7c098336e22f79b0\",\"/knowledge-medium/src/data/recentsPage.js\":\"c2c629728fbfa882\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"aabd2b846c63babd\",\"/knowledge-medium/src/data/referenceBlock.js\":\"1290cb1bbd7eabf2\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"36ad11e94bf956db\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"586b3757f729badd\",\"/knowledge-medium/src/data/repo.js\":\"957dbb04bc8ab072\",\"/knowledge-medium/src/data/repoProvider.js\":\"c8285ea322e9431e\",\"/knowledge-medium/src/data/rowProperty.js\":\"cbbb84816a39c45f\",\"/knowledge-medium/src/data/searchFilter.js\":\"a75228d9a7655924\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"66796221d6ddd613\",\"/knowledge-medium/src/data/stateBlocks.js\":\"9a54179a66f96f89\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"0774896eab4786d1\",\"/knowledge-medium/src/data/structuralInsert.js\":\"00d9190fd0784197\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"bc41eda29ab268d9\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"95935e703f1da38d\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"3b651edeee4d6cd3\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"89ae8d63e301505a\",\"/knowledge-medium/src/data/targets.js\":\"bdb55c4a0559fd84\",\"/knowledge-medium/src/data/typeColors.js\":\"a1c3ff0074d0e0ab\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"f3db757aadf04f28\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"77e3662721a3e56e\",\"/knowledge-medium/src/data/typeExtraction.js\":\"36451b533d837fd4\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"65d59a76e4b5ab77\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"51391abcac7042eb\",\"/knowledge-medium/src/data/typeSeeds.js\":\"ec49f012c9d6b2ce\",\"/knowledge-medium/src/data/typeTagger.js\":\"b174f441afadb97d\",\"/knowledge-medium/src/data/typedRecords.js\":\"685417cf9610be7a\",\"/knowledge-medium/src/data/typesPage.js\":\"58b11cb8ff9e10a2\",\"/knowledge-medium/src/data/userPrefs.js\":\"11a249d73b91f5da\",\"/knowledge-medium/src/data/userSchemasService.js\":\"77b93311c9746944\",\"/knowledge-medium/src/data/userTypesService.js\":\"ae7e654fc4a01687\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"4d7d208854c83f7a\",\"/knowledge-medium/src/data/visibleChildren.js\":\"b736b706f156e139\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"cf09a288d40f60de\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"e8ef64cada45b9f7\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"aebc3a6ac50d1921\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"079711b363fc4325\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"0af43ee371c8665b\",\"/knowledge-medium/src/data/workspaces.js\":\"e24aa741aa850e3b\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"659a515641fa16cc\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"2db7fd1fc7dbc875\",\"/knowledge-medium/src/editor/atTrigger.js\":\"8e06a3cdf65ccee7\",\"/knowledge-medium/src/editor/autocomplete.js\":\"4efb00b94cbca772\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"6dd27ae2d60f21ff\",\"/knowledge-medium/src/editor/contentFlush.js\":\"bc3b363db9dc1a04\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"54179b13a2b5c0b9\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"827628cb3b9a9820\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"a8e51458142c4c12\",\"/knowledge-medium/src/editor/insertImage.js\":\"331e385e977376a9\",\"/knowledge-medium/src/editor/openReference.js\":\"2f27eacfb304b2d3\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"8b7f406f56d2cbd1\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"5f438ebeabacd3ca\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"72cc7b8461c71a4c\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"5856d09934d10a3c\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"9716cf0a8aa2910c\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"c3965532214a2833\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"67b7f053cd9dde5f\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"747cb7a8f2e29456\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"dc0cee0299ed9f6e\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"d97b0e516f26eae1\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"c413a95b9ded30ef\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"19422445bb9a00b6\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"76e889262ff81dc3\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"e2af26218cb79eca\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"886e03ba1cb87a39\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"9152c3164c0822c5\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"bfe9f5a1390f2980\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"e28372481eccf253\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"ed3e4ec4e10df338\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"71423eb06f27ed9e\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"d4bc9ee906bc2e5e\",\"/knowledge-medium/src/extensions/core.js\":\"b02f24d8834008b4\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"4c233f1d73ec5280\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"68fcf7d777d06f5d\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"7f3fdda4a11ef44c\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"84cfda8972de9555\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"285e585c093fce97\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"6882f743f28c0621\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"d4e88c794f6a4861\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"21040cd4b31ce608\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"2f119061352d8cfb\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"1a71f447e5cf50e6\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"17c96e2e3655de73\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"56d539f130d16152\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"36365ea995ccbb6a\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"f7138bb459e2bd04\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"3898149a918179c2\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"fb01acf2e2c597e0\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"66b8b6c8532829ae\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"d0b9b8e1ace6663d\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"707e1fa0c0e53002\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"09e9edb559333458\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"1e505062b6d7e0b4\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"fc8a1c9de42c4f17\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"a0037e0052ed88c9\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"84547923ab23f0dc\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"3075fb83e88b11ad\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"c6e69d27b5fcea7b\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"7a09e7a54cdd05ad\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"493fd6780dbcb873\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"4f7af656b1ce8138\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"8e4f8719ab3b3e93\",\"/knowledge-medium/src/facets/facet.js\":\"3ace062436bc6617\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"b24f80ec8f3ecf0b\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"7cbdf0757c138e15\",\"/knowledge-medium/src/facets/togglable.js\":\"b38acd64c9d13288\",\"/knowledge-medium/src/facets/variantFacet.js\":\"efb519d91a260e6a\",\"/knowledge-medium/src/facets/verbFacet.js\":\"7299673efdd746cc\",\"/knowledge-medium/src/hooks/block.js\":\"54f37a1e78c881a7\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"6e137d0cbf449d57\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"5072607a57426c2e\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"d1d381eef68e05ed\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"1b196595421edae9\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"9ceceb28d8d3195b\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"9ba113b4ce832114\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"d5b6690f42f416fa\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"648de838b74e56a5\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"eaf1fabfa7ad9e4c\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"e5fd0d21db69517a\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"dd269aee13280e4e\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"93c30974731efefb\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"3931eae62701496f\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"9363e8bf2d2b1b59\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"c3748d0f0405c0a9\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"68b90ac1ba94fd4e\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"ea621ade1a5268ac\",\"/knowledge-medium/src/lib/utils.js\":\"31fc7caa004435ba\",\"/knowledge-medium/src/main.js\":\"2c1d22ef33c0113b\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"0b3551522d254707\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"39d3091dfcacd74d\",\"/knowledge-medium/src/markdown/context.js\":\"a50cfd88d8809912\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"76013fe15f181f8e\",\"/knowledge-medium/src/markdown/extensions.js\":\"3d067b72489f0096\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"568ca32a2d898208\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"fe7aa110ed71fcb9\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"5cce70865f21fe9c\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"5e6f30b8b53fa7fb\",\"/knowledge-medium/src/minimal-editor.js\":\"bd21def3306410cd\",\"/knowledge-medium/src/paste/armedCut.js\":\"cb17491a4e2a13a6\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"96b166173f80d4e7\",\"/knowledge-medium/src/paste/clipboard.js\":\"d56fc101db346be6\",\"/knowledge-medium/src/paste/decision.js\":\"1b4f4604dd943f48\",\"/knowledge-medium/src/paste/operations.js\":\"fd7e0589e925ed7b\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"97fc4ff0876fb0f3\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"0c752998a4b62fde\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"fb07cd59daba1ff9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"7596fc029b5e6f97\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"a4e453a3bdc92fc0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"add3be1fcade985f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"6c35f08a5c8ee7c6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"de337f9848bc5173\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"fe0b3d343c70d1f5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c4ad459164cf60bc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b9cbba9690ee81fa\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"462dfcec2b32066e\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"433f682a0c9a1698\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b73651ebf8db28e9\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"d6eeee58092b98ae\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"0e75d856bf3b00c1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"5d1fb42891720ff6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"9c57d5ea31aad390\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"b1d10f2bfb06cb6b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"8fe84d31b56bff1d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"d2b8826952ff9d4a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"076a4b06aec0c5b8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"3b14daaae24a9dc6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"776a37754991b453\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"c79d62b4b0e40223\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"fcf46f6cce95d2ad\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"3778b31263d15500\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"eddebfd8c0742af8\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"812c3a940d2538a5\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"b71fae6bc5c90ec0\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"af69716c3dd2ee4e\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"3c01a2d2c85d9b7c\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"f21dff38d96db5c1\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"e45d8bb85884cad1\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"e760e24209dd31da\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"80a94536432ab034\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"5db7dc690866e560\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"833b930daffc13d0\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"8248cc44750b457b\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"57301260eecc25b5\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"1918678b5aaab4b8\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"54ab49ce80917e23\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"62bd01e814dc55db\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"c00be6618a549146\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"f3a27dc636e831cc\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"7d9c0f1454f86e02\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"e49a2545fe7596fc\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"20f24b4ae047b4b7\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"a4a9561497ac74e6\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"3088da097306ee2c\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"266ee76f1fdc0ab5\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"d98421818e2ffd66\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"d1f709d17d1da39d\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"6739398dbb479670\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"b43a285e979749c4\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"fd76e9c5054f1542\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"d795da7ed2855fd6\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"d38e4f1764eb1938\",\"/knowledge-medium/src/plugins/alias/index.js\":\"e13bfd5448a00f63\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"66b7d4d781b5515a\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"2c72c6b879d91bbb\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"b07d8f83cef65e4b\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"4460ca646ed58afe\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"372b7259a6c92838\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"e8f1468313878399\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"a19232252ccb5b7b\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"b59a46f19e79f418\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"1da5054ae4b32aac\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"0b6aa95c2b058722\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"31cc9cbc872c70b3\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"3da5ecce7df10ec9\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"a36ea41ef1e177f2\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"6c379e8db7a21435\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"8a1fc9c63e383847\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"315e1d423405b4f9\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"d4ae035e9601f641\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"7d0a41c5e199f6e6\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"df75b51379a54ecd\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"1e388dfb26ca0e13\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"2c3fa9e7e21ccb22\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"19cf4697192bfdb0\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"56ec2b088f8d7f69\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"5afa3fb71b28088a\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"113dcb521060658e\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"d08e8019827dcd69\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"0ae17b0b4751d93c\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"39414f0c8229de2f\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"869d3ba93ac4aad7\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"a4f4195d7d08551b\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"c5a5f3c5a0bc514b\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"c75bdf0ff31a8c7e\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"ce43c8adf2310f36\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"c67e70705c341219\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"c8eaae89c800420a\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"5fcf054d16f5a6ab\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"36f9ba666e014edc\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"f10402d2def67c90\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"488bd48d7466f7d8\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"f2f2323c3349f052\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"40d167d6b221c5ae\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"10ebd983b7a8fb5d\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"6d2700e0cc727041\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"09bb719a49364c06\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"d3a5459838697216\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"9d925e677d5c82b0\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"6fe5f79b72d88df0\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"aad5cbcaefefd86a\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"d1c279e4949f638a\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"a52ff02fe7ccdc65\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"70a4214663e7b73f\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"bd4c7893affdb2f7\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"3a89d9a67b78b9d0\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d3cace20675ce88c\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"30fac68701d19840\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"5866ecd773a931c6\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"711e995fd46d698b\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"f32e06ff388b15db\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"419c51a80561a783\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"08c917e59ce30f0b\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"7fce9f683c0f0db7\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"6d8765f8fb43f265\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"12163b5cb42592c1\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"9f34828f1d42ef5f\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"485ed79e37d16a35\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"e7ec019bf14d118c\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"d0a88d17621d538e\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"65ceede440e5d55a\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"435ec3d88bddbc67\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"ddbded1a58edcaf2\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"aa8518acd91b3c2d\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"6988fb34d81883ec\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"93dc6e3e9338eed6\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"59b148ffc6795293\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"611f360641be5513\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"39d26a9b5cd6cee1\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"cd82d391c11052b7\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"f3debf0f5f1196b7\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"4d7ec079570c6cfa\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"ee9610a9b9180b93\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"fb61d7cf0d6284b3\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"bc059ef909d0f604\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"0e78723813b01e7f\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"5a005c7d9434c348\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"34ca2dd5b9dba394\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"d3e57e9619f7b13a\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"aedaed838a7de267\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"1f7e775adf8447a6\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"2a2efe3dac3421db\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"c74c1c7b51e0ce85\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"bc8bc1b72a0a02ab\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"0aa70a57af634ccb\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"ab427183f736cd34\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"3bbcbcb25013fca0\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"1df145e9ab3b8933\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"3914eebf5494a548\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"6a8af4677876b47e\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"284698beb6c0e507\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"86d8eb30a9f845ad\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"e2d0e9f6145d913b\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"7dd9417daeed8cbe\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"48cd8ef8bdaca558\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"14893ba7083f2d32\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"689f22acf4b780b8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"585bfd07b7b4e397\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"f5a344efeaba8f33\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"af46c4e1c184c20c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"24f175c8e84f87d6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"e41c91a4619deaf1\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"51cce8a9d8524012\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"84e454867d2d844b\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"9498a5e8a43b8cb2\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"44d58ac2a526f86b\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"77f4f828f2294ae1\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"05d19d33f486964e\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"264a01392ea09fe7\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"f96b460866fe8486\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e70225f4ee3f7f6e\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6c9a160bf18995c2\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"bb8cedd91b709e2d\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"a528dac32dd44676\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"9c352c0c6d83486e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"65a4bb24c919ea09\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"80acbed2cba1b51a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"9f097cdb0957f243\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"34a16ae794855c26\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"04dabc023adb2693\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"8203b30ed147b7bf\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"c185d666909bfc92\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"567a7df4e8f779f2\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"d4d47f82cfa360ba\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"defe34471a44c866\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"53544450b8708de8\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"a8f31a1f398992e9\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"d5418e847cf62c31\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"578527819a38d6ef\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"e24309b4b18f65a0\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"6e75b636134a5512\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"db127da6a4b367b5\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"03995e3470fea693\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"f29625f62b3911be\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"8735405ac61d4ead\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"cff6c02626b860a7\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"41b90cd469f8c028\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"aaf7bbd1978e89e0\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"10705d32aa68c419\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"10c70b4b3cf90df2\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"5779abecec4f27d7\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"93bce679fcf7d08e\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"c47d88d26a88e97e\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"844c0aafaa6e937a\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"58149b7c37a6b02f\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"0e0f25a49d144b6b\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"4f9a0a97a9db10b6\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"f10d30d9b76fb687\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"a804255be3793342\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"833ab7557e9ad152\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"c4e98e9ed20d45d6\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"3a3ca259a810ee9a\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"236cf7913771db60\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"6dbe1197f534f37a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"b8288ff8eafd7037\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"db5cd0fa733e6e7a\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"a0d3cd85e227e6ee\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"f6e106d43af1f82f\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"ba6d18ff7a987b17\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"8a81d438696b39b4\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"0cbf2e848d203378\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"de2426e31c7dcf9f\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"1d28ee5fbd5a7efe\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"21b47bd907477b24\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"54f786e64f52042b\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"d097f68422a06aeb\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"695322f8a75b8f5f\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"c310fa644ffcd03d\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"e637ebdb85f1ea0a\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"e92b08218490eb78\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"c67912a86c16f7ba\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"79971784032fe018\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"1c18bc7cea75d38c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"c7918cd5a4f2531e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"96e703bc2367681a\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"e3dd8f47dba25f47\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"7cf9dc090c79cd1a\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"b2b47e4d006c5041\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"4e0c2c9c386e3559\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"4db4be297b6cb923\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"88a669ec563892a0\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"cc61cfe4bc9a43b3\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"a867f8ecf8509088\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"1fe25441c84f7af8\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"d3c5773d2a30b049\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"00d512cc2eda7bba\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"185a3420e782cdb3\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"c1660460209dea5f\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"ea0e93e29012a175\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"2adb39aac2f03b5c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"2b3215f5f77f7cfb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"5156016ac2edc18f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"56bf3353bd4d3455\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"c8ccf277e81bcc24\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"1fbfc7933df36c59\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"b9bb3fb4eab29acf\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"d6cd3144f7c2eaee\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"96fb8604f0ab0bf3\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"b2ae5fcd2c95849e\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"5d9b3bc1384fa293\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"cd1b4439da9f5e9a\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"7beffc8a65ee4bb1\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"cd385c98e20a5489\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"5565b4ddb22b1e15\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"6bf727a6834dabda\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"a06d683f5fba3ef8\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"e5f6c663963c3786\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"926d9991fd68f2b5\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"442ad5d4f0468622\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"4b6173a1142e89d5\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7df8296fa8105157\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"16cb909c072d477e\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"1028bcc367267f0c\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"2143f507af15221c\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"f71e19c92fb050ff\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"c2e93970316094c2\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"61f7364d6fde0d3e\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"3cfc1ea6b93a2aca\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"1d2c0b0d52448e59\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"cfd3dc2513a65ad3\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5ebce350cec7435d\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"7df214fd19af99f0\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"a5f8ad7aafbe0de4\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"1f124814cf2f004f\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"17101e5d1b3c03d3\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"46244a086d772c2b\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"a95ffd457894f6bc\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"6836c2245101fda8\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"b63b1932bfad6182\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"5a3367a3d85af931\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"7e159f3496817548\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"5c4655271a830aa8\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"4e91def449ab5b4a\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"3762f8770fc61c94\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"f04e7e3180794b71\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"6b9748aaee1c8fa7\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"bf4c15132899c0ba\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"3b1f2b10cdd55415\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"a703dd6c3f5df3ac\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"d1020cb69094a8e5\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"6bf512abecce8c6e\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"469fb1ee57c91878\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"b837fe9faf80f9b0\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"dc8ca0afb492544b\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"e4e412eb33fa0fb9\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"d49d88875e28ece6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"69a693cb99cfc973\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1eefc9af82456f6b\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"650c3e0365d95ef4\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"339c6c90b952dac1\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"c54aa8ef95e39b2b\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"0357aab7b376ec51\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"1a9d1f8ca874b585\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f40e5e152bfae74a\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"6dd64ed46cc0b5f6\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"f14522c1bb6eee33\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7e58afff3b83c78b\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"abd9aa6e906f6d9a\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"68588703b49137c0\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"ac6494310b280ea3\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"b60fceef5b1e2b2a\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"c0bffd1872ccc527\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"1f3d9b0e2dfade6f\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"f4d9a1af1585e281\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"e405d2479cfbc00b\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"66b7d76c6429ac5a\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"6bbe15796c2b7ea4\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"240080f8827e3e35\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"4339f33a47b275f2\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"199c5a7084e4caa1\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"2a1499de6ed4cf1e\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"fc6940ef9a2d70ba\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"8513a7d4a0a68745\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"f796d7d293d9abeb\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"af405722d6a07054\",\"/knowledge-medium/src/plugins/geo/index.js\":\"f6ebc2355c8de69d\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"bed3c2eb439fdf28\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"757a17d6ccad0b09\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"e43358d770ab3b01\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"e8ed15d53fe5d7ac\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"988f3f28d86ce35e\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"1fbde3a1e3763848\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"92f71f98644bea11\",\"/knowledge-medium/src/plugins/geo/query.js\":\"5cc053f0f5ae08e1\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"059a1fcde1707b4b\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"0bc8669d129698a1\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"777e710415c91874\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"7c36acf7cdbf534a\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"a1f1a51e3cd846bb\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"abe4f76731c19bc4\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"ef91165cac4179fb\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"cd04cc4ad7192034\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"e47a6b948d2602e3\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"be5595b72fbc0f94\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"e28201fa5c56486a\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"dd9d99180073b4b3\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"14a9a365436e52f9\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"5f471d2d7ef2eacb\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"d9fceadd2cbe1b17\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"4ba074d876eb895c\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"3d0f1b3c0e6ed415\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"115d5a7ea8c2136f\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"009de5935aca02df\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"eba257a7e75801ce\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"96563887fa0f3f7a\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"f376da03fa2240df\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"33a8f9cb36ddd09e\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"fa869e9ad3f2b9a4\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"cdb24d5a02053cc3\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"08064b95831f877e\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"406a39925d357cc3\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"505396295616d24a\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"a78f320e8a5e662b\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"4fc539e6a6fdefa1\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"96d1745ea6978482\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"d26e567d101833bb\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"d74b3443a3e82bbc\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"448c417f48f6f3d6\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"072dad707d280c7a\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"cc7557819296707b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"68fb1a003712a439\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"160b940cd9a3564f\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"15ef1b5f82d6a3cc\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"93f74dd40fbb802b\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"311d96a25dafc533\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"2a53ea5aaf7c5e36\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"0d7516154be8e234\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"57425a7cf7615ff3\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"39b94f7b7e65019c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"4e34397ec14df7cc\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"c72385931647590d\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"11269bef1e381309\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"8c7f403ad30ceee9\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"7b7cb226221348a0\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"f0d2aa29914b6d9d\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"dab48406cbd09da2\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"b895c568d92ceb19\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"ba11e27bfc828e18\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"f4255c1d5bfd75d7\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"9960d915658f233a\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"fcde951fc17b70dd\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"37f7019574b84e0b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"d3800f45c2233553\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"16406165bc58c3b2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"93cd9fde9954b64f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"cc5642cdc88629e5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b9cf6670af5c81aa\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b1fa2d8750aa5f67\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"949532ac6e20e811\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"a9cd709f56ed0582\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"9836fb7626c78b9b\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"1669202db60bd94c\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"7fdb63e643fb1018\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"00bb7f2145d5be01\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"6d31746a6b82b6b9\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"a4d0b9eda2154302\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"4df64c51a39c409b\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"031832412f9b6531\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"fc6ca70b89311f1b\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"6fc938e31344506e\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"24d49b1ebb9743bd\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"eec0c819ac65719c\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"eb2156a2e4b626a0\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"c9af646cf7872446\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"79be4b4aca21ae5f\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"5a568841c7fe04a5\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"2fb1cc3584655a44\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"71c7f1143d51d13d\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"61ddfe6caad76e66\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"c218d513524ee99a\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"4b09f9289d63fd7b\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"6b2608a00dde55ad\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"34f2b38bd08a86a4\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"ef869f5288660968\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"082de3ff110579e7\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"f4355e8ff7112755\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"597e45703e51be97\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"e71b77fac2b12956\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"fa25f047e6478e5f\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"5282f3b74a80aec6\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"e18b82beb0272ccd\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"5988ab9cb4e5f9dd\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"41148ca5e5341dba\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"7c7fbfc5bfaed4f7\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"579cef5a24e65244\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"72b73b28a46e8fb6\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"546337ebb8649e9a\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"daddadac8f3af3a3\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"f53fd7d0f53a4641\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"0442aeaceee83c0e\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"61408aa8dd5f0fc1\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"49209635bad97e83\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"b4e7a6a916318895\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"7747b156dcfd0661\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"ed3b27f3220c8646\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"a5e1b7b5e53e9570\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"7a01cc2518717afc\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"09e943056a03ab7a\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"4b3c9cf6c33bbf7c\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"579f7de8826b387a\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"115b52bf70d0b77f\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"c020412220ed1cd0\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"8b70b5d16a4f0e99\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"7990c4ec0d601428\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"128f742a7f4f4754\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"2eaf4aad9fd973fa\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"a70ad3cc321e7c5f\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"72d58ee46bf72714\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"7d7307957c05d726\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"a7a8cd30395a8497\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"bbe479ecdd8a16e8\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"92ecbddaddf60f7d\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"bc887ac6ee870cfd\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"0c4cef72e8ffb5a2\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"d4a171e8240c9d51\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"5ade7c2644da2c52\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"c23f0fd2c0e1304d\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"51782d0e1cb776df\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2d02214309921fa8\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"865983eb1bb528cf\",\"/knowledge-medium/src/plugins/recents/index.js\":\"f7ecdc2bf8b5f0c0\",\"/knowledge-medium/src/plugins/recents/target.js\":\"ba806ad4c2a2bc1a\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"1032f697af5a3d69\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"a9a30af7878f19ae\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"ac0382786ce27d88\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"8feff1e6bc6fc828\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"97402ea4ff9e4fa2\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"78ca9c269ddd3c14\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"9ebeeb4dd31e54e3\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"a038078c86bac1e5\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"12f19f3e56fc4f5d\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"4a5fbc27bd2cdd9c\",\"/knowledge-medium/src/plugins/references/index.js\":\"9624627c722e2c69\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"62fffbeb608006ee\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"43f5789c28d0e4ad\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"94e2ea874a16724f\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"65ed7438dcf694be\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"b2236a5c9cc90856\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"a4f85155e934956d\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"f5eca96edc1e7b26\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b005040f878cf56b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"cd85b7bf6668aac8\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"cc6ebd48c9ac1245\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"0f6155826abed391\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"ad488f649bf4317a\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"328d8fae40e98647\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"30eefe863c1f9003\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"9e0745551a5f39cc\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"86c1535842bc6204\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"eb76aaf2258e7d02\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"cd34758c39b13293\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"de597b225f886202\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"aaf13d0514144c97\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"fa7c38b45daf36ea\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"20a34584847b3964\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"309300b94b9d1225\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"d42e673905a7dc03\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"05ca80f581cf136d\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"8b62afe31966ea7f\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"679e84da8aed6757\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"32de948c969b8563\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"5e151b755b62a1b0\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"d02510415873b758\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"d4f0d4f249a7d4c1\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"989a3937660096a9\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"3739f7238a7c87ae\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"dc204d317c0c5d54\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"1f2e6a6e6c0fb213\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"b219a6b4f9b78b33\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"4be09946637d6190\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"ad32b2d0a4efe91d\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"47febcaf68cf87d0\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"6c5e76a0cd3c2526\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"366786183944831e\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"183743c80b17658b\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"11ee07d91566676c\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"0f8437c669c5869e\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"8acb8dde9f3c0284\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"970715c9a89e1977\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"de219f29e8a141ed\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"ae58a1dac5c57981\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"2b9f34529c695d41\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"989b154dd402b730\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"bfa27105ddac6c93\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"b217783550a2e73b\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"69ea102d8b0eb22c\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"060dabf9beecbf3f\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"773d46a0a4f1bbaa\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"dcd5f803482e3a72\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"3d309eb792eeb4bb\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"d8e7aac71c59db22\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"f34fba42686e0eaf\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"652c377bbda864d4\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"e40f14a548fb158c\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"a56485300e9b7a7a\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"0f33d0aeff0051d1\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"f16bc25185d10fd7\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"954fb0a7832a727a\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"372ac012f6947de9\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"fa6c8fc556725332\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"decad87a7f35e86d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"14793d1cef0b0811\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ab59d1d5bd0147c0\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"cac05f786b9d157a\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"0608ff522c6871de\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"1dc13aefd737803b\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"b5dbf6c439f0cee2\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"a8ff919fac43e00e\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"a6542ca2adcd868a\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"3d474a85578604c0\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"28868515aee8e35d\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"68782c4505e0fb4e\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"a20144aafb96bebe\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"718f8ea3f9895904\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"a1776550b8ffccff\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"2d70257f1a0a16aa\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"6c2ca977010761be\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"dee006169577adc6\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"a9c0cc242d57dad7\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"d0314a4175a3bcb6\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"55fc8183e7bf712e\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"b837981a4d334f13\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"6bf9b577ab08bdd4\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"297119b2568570f1\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"6a42c77900f3d194\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"6000529b471c7dc1\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"1bf8cc57bdb90d8a\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"d627e2000c4bd3a1\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"ba7be05019c3d85e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"2cdff0f8dadc7221\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"ce81ece2a7377a03\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"90057c1105ac4016\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"be5c9ecba917a296\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"cd3202f8726fa5cc\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"10eee91d3f36e171\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"47f0dfbdd89dda21\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"eef91bb4ff03348a\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"8091c79dee6e0a0d\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"4cbc956010a74fd5\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"6c43a780b95bbf58\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"1c30b735d65520b4\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"61d31cc85485688a\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"ddad86b3814c6014\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"9a17d7cd0c197747\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"145fc49405ea266c\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"05aa4ef29479759d\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"9518654467dc9402\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"177b11c3e2fe5915\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"e3e3384fa0016239\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"ae15eb7f74baeebb\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"7addd6f0d535a051\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"d1de15481d592d3f\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"b9426602f589c9ba\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"b2178529f80e748e\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"c4804ea4672212ac\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"10c2b0208523e949\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"5785f0ea183ca0c1\",\"/knowledge-medium/src/plugins/tables/index.js\":\"2bd6a21a3e9b1275\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"26fd04b3bfb0322e\",\"/knowledge-medium/src/plugins/tables/model.js\":\"0f599fb8b4a31800\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"ffb3e28281a45917\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"b7ed120f7393241a\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"50541b3708efc4a3\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"9e9930fb1b47b292\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"c319df3b4cbba58c\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"8c75e288abd4e96e\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"944de4f69e358e10\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"fdd90fadaf4aa243\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"f2918c35b892cddd\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"a3cea034ce7d9d0e\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"eab2e08c43aae40b\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"3cf327db8556fe30\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"a4b363b2dff55e9a\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"a268f607311b36fd\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"ccedae77d2359e29\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"5983bafff23b234a\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"6442814f0880f619\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"af1098217c483693\",\"/knowledge-medium/src/plugins/todo/index.js\":\"b1fea73e40124c7c\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"c51eaa2380859a67\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"fe2b78c391215330\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"74f6fd19a0a4b1fd\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"b7ea318bb6a43985\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"5827fd869013147f\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"164e5c3d2f0f685a\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"6a1c01dc6fa0402f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"9c05956f138065e6\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"4248ae72ee9b973d\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"1f6c3a89933d327a\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"9ef2e85f9c6b0164\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"a715f7003e052102\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"d048f310a81803d1\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"687d616070f8ec28\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"d7cbc1d17b65de24\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"edb9ee8b9df73f76\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"5182e48c3ddb1488\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"5bbd9c5be1d7586c\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"2715340640a5e01c\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"0d9c2d3123e2e506\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"2260fbfde8349850\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"ad48c7ced3b1c8e7\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"a1558d61bcdd7a7a\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"a4bb5836c45f858c\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"08a0cdbbaa4d8f9c\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"4b135e9056bef51b\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"cd45d52ea947ada5\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"3a1e967c1404aacd\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"fb035cd1f899c25a\",\"/knowledge-medium/src/registerServiceWorker.js\":\"8b8f6b34e3dceb1b\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"1f02002a21fdb8b5\",\"/knowledge-medium/src/services/accountSession.js\":\"945610dd4cee9110\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"ec6f528bb914cf03\",\"/knowledge-medium/src/services/authStorage.js\":\"6193cd3e09a0b3a7\",\"/knowledge-medium/src/services/powersync.js\":\"8094e2f9e931134a\",\"/knowledge-medium/src/services/supabase.js\":\"5f20f99a158b6145\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"472bd49f196cf712\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"a4227dbcab3229a2\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"5f51584be4562f14\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"5437f65ddbeecc0b\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"850af370b982e83e\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"5c798c14f351effc\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"7673faadcc188223\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"527e7dc6adbbd2c9\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"36331792b272c99c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"250b246113fee7bb\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"d27ec0aaffef7f25\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"846a2f3965f9630e\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"165faa7b8f7f73b5\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"7031fa6f6fdf4b9c\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"7cec7fa6d03ba3b6\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"d11b1a61d192a0e7\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"13a75074c01c6585\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"7da3d92e5150495d\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"87409109c120d57b\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"ce3339b65955d960\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"5ff5533dfe24971d\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"34558f1fecb1a84e\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"64d939324c771af2\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"9a127faa3c44171d\",\"/knowledge-medium/src/shortcuts/types.js\":\"6882c08ab636f2ea\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"a6a4310f8c8f50b0\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"b1efaeff9edae164\",\"/knowledge-medium/src/shortcuts/utils.js\":\"fa75ae049fcf1a13\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"843b145dfa2ed106\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"a71f0ab489fad59e\",\"/knowledge-medium/src/sync/byteTransform.js\":\"e50b60566cbb8ab9\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"41eead208281d4c1\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"91bcb79d691116b7\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"a59cd589d9cf4345\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"a78b25ba24b65a4b\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"92c6292e66df6e29\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"6c4d5d69e692821c\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"0d61cf1330bda21f\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"4ae9a867141c74a4\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"ea7d10df71d63039\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"8d5cf1d77d9f4906\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"4c288aeecd3774d8\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"818a126c10cbfa49\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"510978293e9d7a48\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"fe97f83d5bbe5ca5\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"305af8a5dc8af415\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"814bb1043f95bda8\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"625a3589e637128d\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"7d96a1de15128737\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"9abbdd35867e8649\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"43d24e28612d8b67\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"07d31ba8dba34f30\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"e87cf89684343c34\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"b84bfe0ee6c4bc2e\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"3a71fada6a098458\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"d88edc628fe8df33\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"6cc0da01b29eb162\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"28758ed6ef8a0f6f\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"7e251b8e8a417820\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"27f6cc0574f19747\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"8fa4349f640b6acf\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"0afeeff600803bb6\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"1ca0baec07f83e50\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"50887ddf6bc5b6ef\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"c61e00fa7bb6356d\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"24157ab8b5b57787\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"8e9ca20eac0af493\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d6d9fc3511d9d4dd\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"2a56cb2a8284bf58\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"86e002f031e4942e\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"2bbd4edca5f1fb3d\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"45c7ef0d1eb94c6b\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"038a105afee2ea38\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"171888a306bc1266\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"30b11305c20f6728\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"8d44141c287c787a\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"10684381e88f7a38\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"3bad38361d5b21c2\",\"/knowledge-medium/src/sync/transform.js\":\"ec8750f151ebd43e\",\"/knowledge-medium/src/themeBootDefaults.js\":\"194c55acd578d559\",\"/knowledge-medium/src/types.js\":\"ceecdfc56a09c04d\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"88ee0d036b71fc25\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"dd79e8849eac909c\",\"/knowledge-medium/src/utils/array.js\":\"101e205b44c704a2\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"841b5e5958668e96\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"771003f89fe18330\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"ddc9904241d49686\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"4039334579978f1b\",\"/knowledge-medium/src/utils/callbackSet.js\":\"580accccd0d3d172\",\"/knowledge-medium/src/utils/clientId.js\":\"5585e305411541dd\",\"/knowledge-medium/src/utils/codemirror.js\":\"704caa3b7ab8cdd1\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"83c9456d7930661a\",\"/knowledge-medium/src/utils/copy.js\":\"54b57d4b416d8d85\",\"/knowledge-medium/src/utils/crc32.js\":\"5bbb9fb7008633c7\",\"/knowledge-medium/src/utils/dailyPage.js\":\"aaef5d2729d0293e\",\"/knowledge-medium/src/utils/dbForensics.js\":\"321b042e35fffff7\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"4c371f1dd8fadbfb\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"b8f131939e30bb7a\",\"/knowledge-medium/src/utils/dialogs.js\":\"4c0670f2b402b03e\",\"/knowledge-medium/src/utils/dom.js\":\"97c367057fa4431b\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"81e36de541bbf3cc\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"6d9dd040261e66ad\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"c2da8df87c9d0648\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"f891861f5659ec1f\",\"/knowledge-medium/src/utils/flipSlide.js\":\"9aa5a7f6bcd37e43\",\"/knowledge-medium/src/utils/fnv1a.js\":\"2dde4625bc55e411\",\"/knowledge-medium/src/utils/formatBytes.js\":\"2d33e1df151a255b\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"d89ddd86c5aca76c\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"06f8279e2873dc12\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"d45ae84fa6d46617\",\"/knowledge-medium/src/utils/importFile.js\":\"3ab31cd954be83a6\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"a5d070fad659212e\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"87ee2bbe47de3b88\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"897e0066ffe10792\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"4dd319edbedbf0ff\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"55cddb82c9eb8dde\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"85dc6468e7c1258d\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"113b915e01e34196\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"0ee629af2e82adb6\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"025261b30662c89c\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"19abd1875d80169b\",\"/knowledge-medium/src/utils/markdownParser.js\":\"00cff3ff3a2ad5e2\",\"/knowledge-medium/src/utils/memoize.js\":\"15feab1ee5ad4519\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"29710e121de0c058\",\"/knowledge-medium/src/utils/nameList.js\":\"f210cf45924c2fc4\",\"/knowledge-medium/src/utils/navigation.js\":\"034ae8b7294c8da5\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"8ac3b7ae5927271c\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"2d149897587204fa\",\"/knowledge-medium/src/utils/panelClearance.js\":\"ae2179a795445a55\",\"/knowledge-medium/src/utils/panelHistory.js\":\"266a88146c29f737\",\"/knowledge-medium/src/utils/panelLanes.js\":\"b03792506cd5a79a\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"0bbaf3d6a61cfc59\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"690fa9358fe1c809\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"b88e45e41498bf84\",\"/knowledge-medium/src/utils/platform.js\":\"acd591212bc22d26\",\"/knowledge-medium/src/utils/pluralize.js\":\"5e23b83ce2d2d24c\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"f42d798f3e0f14a9\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"d67cabd15301ee79\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"31b37cf1fe8a4365\",\"/knowledge-medium/src/utils/react.js\":\"0fbb1ca1b5238987\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"6d275030f4127e3d\",\"/knowledge-medium/src/utils/relativeDate.js\":\"e81da05b96a7f499\",\"/knowledge-medium/src/utils/relativeTime.js\":\"6a288590b32d1d17\",\"/knowledge-medium/src/utils/renderScope.js\":\"5ec8f4ec47c3fd31\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b5b6a11092caae0b\",\"/knowledge-medium/src/utils/routing.js\":\"06ab3b8c23ea84ee\",\"/knowledge-medium/src/utils/safeMode.js\":\"16f11bc80f1f379b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"e07d05e89370f4bc\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"ffab4372e7b4bc5b\",\"/knowledge-medium/src/utils/selection.js\":\"e441ed3cd742da6d\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"33f7314efa394ba1\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"7e9f448273aecf72\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"401eba46a8232f1c\",\"/knowledge-medium/src/utils/state.js\":\"f3d0da8578e228a6\",\"/knowledge-medium/src/utils/string.js\":\"353a633f1b9c6457\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"421409b08231f173\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"dc67577c1f2172bf\",\"/knowledge-medium/src/utils/toast.js\":\"5962069f779885c7\",\"/knowledge-medium/src/utils/toggleStore.js\":\"68da46b52c163bd8\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"26e30068686cdcac\",\"/knowledge-medium/src/utils/userActivity.js\":\"98d12333e0b0158e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"9320463e24539841\",\"/knowledge-medium/src/utils/viewport.js\":\"6fa3e85e0f78572f\",\"/knowledge-medium/src/utils/webLock.js\":\"cb8632fd8c8c0e47\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"03e9716f09b398f7\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"1ee20961155216ed\",\"/knowledge-medium/src/utils/zipArchive.js\":\"a12b987137258a73\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"a3674c7c7742f7be\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"b29f7a5570eac56d\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"d9933b189e475a77\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"9aa2811278a98f20\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"2bce590ce58f29d4\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"ffd489f4763b700a\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"4a32dfdfcec48d20\",\"/knowledge-medium/src/vendor/react-dom.js\":\"1a7418836fef7d20\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"ddb9a3ea47bc4576\",\"/knowledge-medium/src/vendor/react.js\":\"0fa006f1a4d7eeaa\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

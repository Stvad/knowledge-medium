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
		buildId: "f299544d83a1-7f0b9787",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"a679bbc89646386d\",\"/knowledge-medium/index.html\":\"a679bbc89646386d\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"aecd838431901431\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-C0-yQzuk.js\":\"6a21fdfb3e681c70\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"c26b012e2ecd632a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Bkfg4Ayz.js\":\"0bf95c3ed04fdc2c\",\"/knowledge-medium/chunks/FacadeVFS-B0b8sFoR.js\":\"5231f72caeb2d225\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CFeHmcW1.js\":\"8d6ccaed1ec5b9a0\",\"/knowledge-medium/chunks/MemoryVFS-CLnaMEh0.js\":\"8fea6200f7d926b9\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-0uwRYKuq.js\":\"de25811f76ad2b7a\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DGs19TF5.js\":\"9d1f4d231c01c691\",\"/knowledge-medium/chunks/Preview-CwTPIhAX.js\":\"cd426681f100a8c2\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BuGGENa6.js\":\"ed295fd684e1a42f\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-CkGQ5Nqp.js\":\"32d4fe844db04cff\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-DvVQ2xMw.js\":\"0c2756ce86fbf712\",\"/knowledge-medium/chunks/freezeExtensionImports-DNK-FH9t.js\":\"97c55871dfddc4f9\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-Bqh4JFXS.js\":\"6e7cc9bf4e13bc1b\",\"/knowledge-medium/chunks/react-CJZsyKg7.js\":\"8583887c9a0d727f\",\"/knowledge-medium/chunks/react-CblBCohr.js\":\"d8dddf3b0bb5759d\",\"/knowledge-medium/chunks/react-Ch9oMX52.js\":\"e603ee721a512ffd\",\"/knowledge-medium/chunks/react-DAAr7I7t.js\":\"1e9116c3856adad2\",\"/knowledge-medium/chunks/react-D_ydvDXM.js\":\"ab9ed5f055e25658\",\"/knowledge-medium/chunks/react-DcYLf8-x.js\":\"4d3128b6e3e70add\",\"/knowledge-medium/chunks/react-Dow4lVk_.js\":\"d14383aede3c63bc\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-9TPuf-Rv.js\":\"459a716d56dc6561\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BNjh03uW.js\":\"82e7b3086a0e67cc\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Bkm8UYsx.js\":\"fea745b744ae9d8c\",\"/knowledge-medium/chunks/server.browser-C-2B4qSx.js\":\"55c1e0b91233b112\",\"/knowledge-medium/chunks/textarea-Cb0uoPuM.js\":\"72248d869bb10437\",\"/knowledge-medium/chunks/ui-BborVSvO.js\":\"4554cc275e3edcb8\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"e27026d84241c2ed\",\"/knowledge-medium/src/appUpdate.js\":\"fe3f192b82bb2773\",\"/knowledge-medium/src/appVersion.js\":\"f2debb781ea8ba13\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"6576be6e392c4dba\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5499a807905a92e9\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"2c0a05f20e919c58\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"08113a1595f20219\",\"/knowledge-medium/src/components/BlockComponent.js\":\"cfa607fecde5a647\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"a531b249fd1c2f0c\",\"/knowledge-medium/src/components/BlockEditor.js\":\"6c6d2c7b0bf52122\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"e5cf8f8cad43c1f2\",\"/knowledge-medium/src/components/BlockProperties.js\":\"0759c8f5d0411602\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"51081b8f3ffa96cd\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"a7fb258f8e3f7913\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"8a51d10cb6d9f1c9\",\"/knowledge-medium/src/components/DividerHandle.js\":\"8084121fb46928b8\",\"/knowledge-medium/src/components/DraftEditor.js\":\"7f059f5cd2ce3cd3\",\"/knowledge-medium/src/components/GutterPill.js\":\"4b468c03c0f88eca\",\"/knowledge-medium/src/components/Header.js\":\"25eab37f91067757\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"78c1533cea2e6b03\",\"/knowledge-medium/src/components/Login.js\":\"f2fad104f8ba3d78\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"01e0d08257c879b6\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"fb65acf0f9b9a4f7\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"72f919cb7e1e1cd8\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f3fe60cc45602113\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"b3af31c19afa4ad8\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"95a7f0ef615ce8cb\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"732f2282cb4763cc\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"fe28bfdce895c62c\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"289d55cd7b5b66ed\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"ee6b20281377c877\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"f7245b86e19688f6\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"1329b8eda3bedbea\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"f6415bd1106b526e\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"d90679fe8279bb9a\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"55c74687f789cf09\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"c3d8f5b456bde051\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"b98e62c6cbe811e8\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"65cdbaf0b078edc6\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"ced4e9b890e87c01\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"dbe86122bb1691ed\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"773888141742df77\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"98ae2016fd9426c0\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"54064391156800c5\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"4327f8d901ebad4c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"06c08ce615d2941e\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"53b33f3793a8ad29\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"283da0ea3bc7188d\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"a6accb961fe97ec0\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"22f3df966f9949a7\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"e1f2c7f43605644e\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"9ff11aaa44cd7b0e\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"6b530d46c31ed89b\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"96d9c019525d9eb8\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"dca85ca4058a7f4c\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"0bb23891bf854df2\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"ea743e3aeb141554\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"7da6ddbbf751b6ed\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"5771d0d24d02563c\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"d0bed1d8db40983d\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"98abb3dbcfab5a1c\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"b8ab1e4f6723ec86\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"edc6444f03d3161b\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"4bb1c6a24e8aefd7\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"41372dfd5511756f\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"d5a2073e07544e14\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"9e306f78d175cb03\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"916ce32a1e04e4b9\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"927dc1caae557e09\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"6f8961937de49d43\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f2d474215210c3df\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"f721d4e6657f2acb\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"8a00d2c4490bf679\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"939a4c61d6106e06\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"30aab98e5f26133d\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"2d900c1fe7d48fe4\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"f2fe6a308f09c75b\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"83c620fb25fec547\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"b980d99c71ef8da9\",\"/knowledge-medium/src/components/ui/button.js\":\"0eed766574f29bdd\",\"/knowledge-medium/src/components/ui/card.js\":\"43f73f9bedf2b7df\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"6c74936e0347550b\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"4b382bd00c0eb6da\",\"/knowledge-medium/src/components/ui/command.js\":\"81ac0f70e872bda7\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"f49e95db43018b08\",\"/knowledge-medium/src/components/ui/dialog.js\":\"4b8741b9002f3daf\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"01adfac5d6fa2443\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"40b9c3b2f72cae66\",\"/knowledge-medium/src/components/ui/index.js\":\"c9eb6a7f0be8fde6\",\"/knowledge-medium/src/components/ui/input.js\":\"76ee1df138557a00\",\"/knowledge-medium/src/components/ui/kbd.js\":\"6f595d3d6d2f1b95\",\"/knowledge-medium/src/components/ui/label.js\":\"a3bfdddb68b95c57\",\"/knowledge-medium/src/components/ui/textarea.js\":\"4e5597e5aa3a3db4\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"fa3eab596133f249\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"59a52302c124c33f\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"af894a22ee2923c5\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"1df26524633ace92\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"1e58e5bd5b9dc97b\",\"/knowledge-medium/src/components/util/error.js\":\"1b4b8f78e264dac7\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"793e199c188bbcb2\",\"/knowledge-medium/src/components/util/suspense.js\":\"eb455b39a0f6dcd4\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"eefcb93e349cd025\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"8da92a96915fc880\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"796a23d90c38e5b4\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"4eea0948e5d824be\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"838286137083c8ab\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"9360c17415d7362f\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"220942751e096912\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"0fe763092a84daa8\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"f70bd6194c829f20\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"9f3fae6a2355c274\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"75d4ddd1c1837e36\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"b335ce02a3ee377b\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"49f5ba00bdb51d27\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"8c2f1f5b2ceeeecd\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"db7640bf81fdad52\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a39a80ba38b3942b\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"8d2a056dfb8e0eb6\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"32a1b0d3aea6ed15\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"8c03bffbf7caac90\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"19c355b20876d6d6\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"30c8b0296d3420f0\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"ed2815049d97f1e2\",\"/knowledge-medium/src/context/block.js\":\"0331fce232dc1a22\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"ab1c4551ee02bd92\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"c4cab2469b1b52cd\",\"/knowledge-medium/src/context/repo.js\":\"60e9eecfc2af8d6d\",\"/knowledge-medium/src/data/aliasClaim.js\":\"40adf5168ea55305\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ef7638356b696691\",\"/knowledge-medium/src/data/api/blockData.js\":\"c9fc8c0745c25135\",\"/knowledge-medium/src/data/api/blockType.js\":\"82792ddef4bbafd6\",\"/knowledge-medium/src/data/api/changeScope.js\":\"c3f787076dbc01a5\",\"/knowledge-medium/src/data/api/codecs.js\":\"fe8b14188e1e3883\",\"/knowledge-medium/src/data/api/derivedData.js\":\"5e186acfccee9074\",\"/knowledge-medium/src/data/api/errors.js\":\"3bb1cd1854f7be26\",\"/knowledge-medium/src/data/api/events.js\":\"ee3a8b45394efcac\",\"/knowledge-medium/src/data/api/handle.js\":\"f3f8758820b7108c\",\"/knowledge-medium/src/data/api/index.js\":\"9b4d1631e9aa266c\",\"/knowledge-medium/src/data/api/mutator.js\":\"f22666bf9f035ca8\",\"/knowledge-medium/src/data/api/processor.js\":\"b8abb27d27b26e0d\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"a1e4c90b51d0a966\",\"/knowledge-medium/src/data/api/query.js\":\"3f8545d440a0f932\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"fb974599ec84485a\",\"/knowledge-medium/src/data/api/schema.js\":\"f3f8758820b7108c\",\"/knowledge-medium/src/data/api/tx.js\":\"f3f8758820b7108c\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"752fe047550b2e77\",\"/knowledge-medium/src/data/api/user.js\":\"37f71c1f4a4991a9\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"1e63b1439ca8b3dc\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"b3029868cb3b9199\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"4ed244f7c68c8e96\",\"/knowledge-medium/src/data/block.js\":\"109c49f8c6d63ed7\",\"/knowledge-medium/src/data/blockCache.js\":\"0cd85121b859af91\",\"/knowledge-medium/src/data/blockId.js\":\"3fc3c8490b75cee0\",\"/knowledge-medium/src/data/blockLiveness.js\":\"5b42fb1896345c9b\",\"/knowledge-medium/src/data/blockMerge.js\":\"1e06a3ad99f1a67f\",\"/knowledge-medium/src/data/blockSchema.js\":\"85fc4f4b6703037b\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"57a35726abbde6fb\",\"/knowledge-medium/src/data/blockTypes.js\":\"ac6c03456206c1e9\",\"/knowledge-medium/src/data/childrenView.js\":\"a110c1f1eb46af5d\",\"/knowledge-medium/src/data/clientContext.js\":\"79c8c36742977d15\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"c9762724eae681c1\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"c8b7bbc385942b94\",\"/knowledge-medium/src/data/derivedIds.js\":\"009f4f1ab6331bf9\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"7c552b285289eaed\",\"/knowledge-medium/src/data/facetBridge.js\":\"7ec90c446e3c62ed\",\"/knowledge-medium/src/data/facets.js\":\"cc4d77f793af7764\",\"/knowledge-medium/src/data/globalState.js\":\"e69cdc64420ccc80\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"a914b4603e2126bd\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"edc911a92a932629\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"c911cbdfcdb68627\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"b2fd0ca9a38a10bf\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"c73cae77d564dad1\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"c7c18ddae33e0ebc\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"ff1577aa8f81d223\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"432f0530521f516f\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"355b69d7eb36a6ee\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"286d489b027f6798\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"fa6bedaa7dd767a2\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"f1d5aa33cf762537\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"ae50bea487e8898c\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"2f903a70365638a0\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"cd6fcefce993ad60\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"1fd0ccf4ef6a4c22\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"b6a43e06533cbc37\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"08495344e028ee62\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"59403f1f91c753f8\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"a0afd69cdf46a51c\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"139d2e5ba852df97\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"a4997f2657711a6d\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"b8b10249703cc0ac\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"b754d6594f3eabb9\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"640889fc25bfad19\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"eb9b015c9535679e\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"d0586ce5635d7df9\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"115b6ef2fa5311c6\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"9e82f3a7557daa5e\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"780181f37a59104d\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"56fb595e2b7380c9\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"92d5470305d3670b\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"b45cd46221da0ca9\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"c220fbf096b329fd\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"f31f25df71b6d723\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"65727c7d97e473a4\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"a701515214da95e4\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"b4a1759443e544aa\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"d3100b782535f835\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"c92da46236f06d1f\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"ee7cab97b537eee2\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"038109313586a1e4\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"35637afd2f476e52\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"62db3931ab2f4f57\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"6b6add6afca824a3\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"1fec86d7c3480a42\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"0fc5658261ea67af\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"7d41e36e581f849c\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"58ccad17777c8aea\",\"/knowledge-medium/src/data/invalidation.js\":\"0a7e29c08a676846\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"6441c5c67c55159b\",\"/knowledge-medium/src/data/kernelPage.js\":\"65464a6302194bbb\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"79e0be23e73c8359\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"97c1735f8a3088ee\",\"/knowledge-medium/src/data/localDbStorage.js\":\"0a13c449ea7ae9cb\",\"/knowledge-medium/src/data/localDbVfs.js\":\"362148fc61604ec6\",\"/knowledge-medium/src/data/localSchema.js\":\"edd3b87e31eb0e35\",\"/knowledge-medium/src/data/maintenance.js\":\"bae2c92f93aaa172\",\"/knowledge-medium/src/data/mergeProperties.js\":\"ccdf23ff3ae6982b\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"1599b52539007634\",\"/knowledge-medium/src/data/migrationsPage.js\":\"6bdad39a20293957\",\"/knowledge-medium/src/data/mutators.js\":\"0c8fe1d405ab0358\",\"/knowledge-medium/src/data/orderKey.js\":\"da10f55e7cee2b6d\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"1bd7261ed3219da8\",\"/knowledge-medium/src/data/outlineSurface.js\":\"c3b215e070e79d41\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"97b8e15923dec346\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"99e4c5f5f4106887\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"e70dee28c99c8589\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"e80d42fa67a1d327\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"15e146a222f96f76\",\"/knowledge-medium/src/data/properties.js\":\"cc97f13e7b2ff203\",\"/knowledge-medium/src/data/propertiesPage.js\":\"7a09c65a28a9f53b\",\"/knowledge-medium/src/data/propertyChildren.js\":\"0781f59e6091854d\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"cf87a2303dfc85b4\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"aa882f8d42cfd0fd\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"7e1a089ababf2472\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"56cbb0b12178e6e2\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"dad7e65f6a435b9a\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"3cc76b32f3d0269b\",\"/knowledge-medium/src/data/propertySeeds.js\":\"86b12910d91717b2\",\"/knowledge-medium/src/data/recentsPage.js\":\"a7b1adcf4f04f39c\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"13e4cb4d88687105\",\"/knowledge-medium/src/data/referenceBlock.js\":\"30fcbc0ec83e2459\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"75faab59519ae2ec\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"d0c82fcc5fe2db64\",\"/knowledge-medium/src/data/repo.js\":\"4a7e6ec7f21cf21e\",\"/knowledge-medium/src/data/repoProvider.js\":\"d817a2e19cf2db08\",\"/knowledge-medium/src/data/rowProperty.js\":\"f85d3ad012b6f97b\",\"/knowledge-medium/src/data/searchFilter.js\":\"566163a11f2047db\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"3f921f2efa18094d\",\"/knowledge-medium/src/data/stateBlocks.js\":\"1bf9c3774eb9a144\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"c937aa209e00c95d\",\"/knowledge-medium/src/data/structuralInsert.js\":\"ab3b74755822b527\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"6ea07eb10c3bf1d1\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"4a9e3567b5514266\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"bec404f7e6554e4a\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"ffde110ce9f8eb8a\",\"/knowledge-medium/src/data/targets.js\":\"98cca736a9aad0ba\",\"/knowledge-medium/src/data/typeColors.js\":\"3a9528bbed4776bb\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"4ee17083c3ebbb7f\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"b508be3d03770b6e\",\"/knowledge-medium/src/data/typeExtraction.js\":\"12f190f74b898e7a\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"a809f6edb42c3948\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"4606c5bb93f2549d\",\"/knowledge-medium/src/data/typeSeeds.js\":\"5561ff84ea81dfdb\",\"/knowledge-medium/src/data/typeTagger.js\":\"4429d0f1eca917d8\",\"/knowledge-medium/src/data/typedRecords.js\":\"8087ed81197ac3c2\",\"/knowledge-medium/src/data/typesPage.js\":\"c68d85f829068416\",\"/knowledge-medium/src/data/userPrefs.js\":\"186f553c18958643\",\"/knowledge-medium/src/data/userSchemasService.js\":\"14daa1cb87621a72\",\"/knowledge-medium/src/data/userTypesService.js\":\"217d0ef09752e3cc\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"7a2defd24f38c33c\",\"/knowledge-medium/src/data/visibleChildren.js\":\"7a594e71ebbbe335\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"86694654e73efad0\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"d1a44501602b2e68\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"a458440563f30b56\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"6cd355b204673a3d\",\"/knowledge-medium/src/data/workspaces.js\":\"823587bce2aea336\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"b9a5ffe93b101409\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"d3316d7da761fc82\",\"/knowledge-medium/src/editor/atTrigger.js\":\"71b74f3d3b7c3b8d\",\"/knowledge-medium/src/editor/autocomplete.js\":\"64591dc4745fe728\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"0d1e6da2f960dad0\",\"/knowledge-medium/src/editor/contentFlush.js\":\"ae9e02986ceab2a7\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"a5d046088cceec93\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"063906b4c0ca77ab\",\"/knowledge-medium/src/editor/insertImage.js\":\"9f687abfa6731ba9\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"c4ac06e2e9540ab6\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"5e6b2ca253d7583b\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"b41031a0949f9f6a\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"31ec919a4bd9ebd9\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"3c2b09a7f052b93e\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"2dd6cd8c24fb73f3\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"3a068ebd7a3cef80\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"2459472d017c31ad\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"fe68aba89adf898e\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"38672a995a4c38fc\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"cdc709387598a789\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"cb2eb77cbc5d1515\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"ec2291b90e87534a\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"719302fcf4bd98db\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"58323825683498ea\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"ae236be0ca4725ce\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"4a5009e8c9ed7b54\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"bef8fecda57797b5\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"046a468f0f04c75c\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"09d22046919b79d8\",\"/knowledge-medium/src/extensions/core.js\":\"be2e42147e584351\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"2cd7437c85996e78\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"90bd5727f6b7a49d\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"ecfa1aa351c2e919\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"7feed44313d80b8b\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"67b841ccb2bfc5ae\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"488a35147ec04854\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"467b69aeb2ddb914\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"8346eb14372ec8b9\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"f8bf5e4d8173e3b0\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"ef492689f732bf2c\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"7b104bd59ba1abb8\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"5ec7662a8114f37a\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"e5c0e0dccaff324b\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"4e55607a03da8291\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"67b43cc5eafae8c8\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"1b4d62f3f24337a4\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"05bffc1c1520cac2\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"b61be3ffd0aa10a8\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"795e1bdedd892f85\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"3091be7cd387de5c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"d215a5746db994ec\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"33bc60fc4a4cb108\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"e4b2889cf4ddc406\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"7039396a196f0f07\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"38b31d874463b722\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"b36d3a817c276edf\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"065c24cf39a66360\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"de27aa4a4539f9ef\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"b152374fc24ce5f5\",\"/knowledge-medium/src/facets/facet.js\":\"ff936dbea6d19ef8\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"459f2637748a410c\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"fb832ef656f02e8e\",\"/knowledge-medium/src/facets/togglable.js\":\"e8c5fa1edc66194a\",\"/knowledge-medium/src/facets/variantFacet.js\":\"3ec6378d73176e6c\",\"/knowledge-medium/src/facets/verbFacet.js\":\"c813e769a44caef2\",\"/knowledge-medium/src/hooks/block.js\":\"c358d756fed98034\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"3bd129d63165efa1\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"9d7fc866bbaec15b\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"8aa708dfdc33c115\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"614431b9de1e50e7\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"f05fb1162d09a445\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"a546a6a9f56fea66\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"4a46178b9afb035f\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"f6c206b9e5bb0fd7\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"c5535d230b102dc4\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"f788dc2368635c6a\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"a2dab40fc411d631\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"1f65c22e9ea719c3\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"37b04ec6676c3fac\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"c6cfd31b115b721f\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"ba4beda62abd3297\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"cb55b93ddff6edbb\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"439db3adf8af4e39\",\"/knowledge-medium/src/lib/utils.js\":\"5e792812d93c2a54\",\"/knowledge-medium/src/main.js\":\"2ae8480e002ad631\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"19a1acf84f883efd\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"69b9f36d333cc8a0\",\"/knowledge-medium/src/markdown/context.js\":\"2964354065c209da\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"f81c20dd7a288221\",\"/knowledge-medium/src/markdown/extensions.js\":\"08cbd17706d4519d\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"fa412bd62a5df09b\",\"/knowledge-medium/src/minimal-editor.js\":\"fe5c529767a06e9d\",\"/knowledge-medium/src/paste/armedCut.js\":\"d4ae59665dd4a31d\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"669679131c924b11\",\"/knowledge-medium/src/paste/clipboard.js\":\"453ed93b6dffe916\",\"/knowledge-medium/src/paste/decision.js\":\"6ac4aaa412126c98\",\"/knowledge-medium/src/paste/operations.js\":\"1a30757a4fb6e238\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"9332a6873475e1b6\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"19fdea870caeace5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"161adbb79dbf75c3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"d991e3e3a4d04b11\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"89b2a152a8119dc3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"711673fd6a5848b6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"91f063e326d9138e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"5dce1f349b4768bb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"8eca4a061aa152dd\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"7d458286f464986a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"88fb89254055150a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e8b8f31f504d0c2c\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8fd42fbf8ea4b6e1\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"6bd62e86d706f587\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"67b76df237c5141d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"cbaf87e27e4cce27\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"821ce60f1cbd4dce\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"89d8b994162d306d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"b355a339e24b2300\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"de2b7de49ee06a3b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"7530fe7f74a9eaa0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"5745d4307a95b073\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"d4155b52414ef0f5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"07e56e6e6063dcc9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"4707b30c254b636d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"abb4e889b95321d6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"965af58ade1a91f2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"2472c0b0db2a320d\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"1ada523d3448b187\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"a43c074931a356fd\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"229e685b864aa695\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"7c06c96f18c5870b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"5a78927109140a6f\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"6687303516564993\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"eda420de01a72528\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"97203172d1e10934\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"e87f2c6feffc5e15\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"df1853dd23a3d860\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"39a3d143c7a3acd3\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"bb518e4b6900d8c7\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"f489d2b3f6544c3a\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"c61223563d94a697\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"a3ba1d716c53da71\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"3b7dc2cb5700d524\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"9569e12e9eb70ba5\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f38ba2757db7be0d\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"322b508ada0ccc41\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"dd25535b620af150\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"0b5390196116f499\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"aa3b36febe07e344\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"841046ee599545a3\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"274eea7ab313d0a5\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"0d1aef3ab5a9e25b\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"02dc8a14cfaea138\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"42331e3df6404917\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"7307da81c58db5d3\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"2d018d1b160c62fa\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"88737680ccbbaf13\",\"/knowledge-medium/src/plugins/alias/index.js\":\"b7643c5a470d5974\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"06425ed79a32ccfe\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"a803120c36d80983\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"9c6af83d70c31cee\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"1ad249d618244ed1\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"ce74b1a17703855e\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"7762c8f03ffece1d\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"002c7595d0651e53\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"3f08dc075b418448\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"c11ec01ea94ba478\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"695ec7a8a8728bf9\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"32b14235c1f70ea2\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"0006a12315451037\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"7fdd0d7acb4f557e\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"baf10f207cc40a8a\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"cb73ec7887876583\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"673f6c37b6be10f6\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"ddde9f8a1d905f49\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"f69946cfeef15198\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"17a95fe972164dfe\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"6720bc2590712fb9\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"4597352b6f28d59e\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"e5e0bf3401701256\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"40574fe99bbab67f\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"dd0be697ca1f499d\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"791791f24ed3b778\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"6ccaf0e986ec3475\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"3dc507e0e21143a9\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"71ebeac43307fc37\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"0e2a533dea3e1c89\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"d8d533ade05a5d86\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"660193bb6565b6fc\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"a267f7d575a54bea\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"3ed9c2fab2a187fc\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"254e783bceda0f18\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"00ccc851e623ec6a\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"56734cc0ef8f1def\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"eee7a63ca6fe07a1\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"fc5054ed56de6489\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"4726d7cc111e5f97\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"1da5c672ca8d2537\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"49c4278b30de39a9\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"d1023d517130b5e4\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"8c1bedc7d33a4f12\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"bf4a0eca8e86757a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"cc9dd968b2a3897d\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"84fba8731dc8e529\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"d00482d176815927\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"fdcaf7c01795615c\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"bb207d3232eda3ee\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"87b5412624377949\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"2b199f5c59ba6ab3\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"805c428bc67c9ade\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"792a1ee91e1aee56\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"af0f4fbf39cf9714\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"6bfdfb2df56b6881\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"2b40be60abd61e8c\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"3e50bdf8b662c182\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"bf6c2fc644e83dfd\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"322999df4eecf514\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"0bf40f731acf62ef\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"08b5f7fe45d666fc\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"50d331b37c7195e3\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"98c48738a3326bd9\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"2dbe118dcbf52853\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"31c535cfd3c43ccc\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"1cb724d4ddfe83ca\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"d5267d6c77cd76cc\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"5326b8981a256f15\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"421d6903446078b7\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"07a316b8e3ffdb88\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"b6fa06a452e4adad\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"155127b63bf4dbe3\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"d908c4e61141b325\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"7fa8da5d794c3434\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"7bae56b7e9d7c059\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"158bb327c036e0e1\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"ac5bfd872176c113\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"ad0e721214b3fb5c\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"a192d9765be7a2f4\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"94e163469b4dbe8c\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"46ce123c045bad20\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"c6ad659d276c7f7e\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"942ff85e7442abb0\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"5af37d65f960b00f\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"518239e7e2598663\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"f17a77922fbafc0c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"137dcf78c020ef1c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"c8c690f17d43d743\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"45725e0ae3bc3a32\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"9849b7a46713c818\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"718aa3db368e277e\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"5481f83938c1d298\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f3dcaf99d88ee3f4\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"8cb32053b605a035\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"6f03770792afd0bd\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d8b8c32c0e449718\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"5715e41a5a27153c\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"ba32cec7d3530c86\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"446c33eee1ff3d59\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"44ec9abf469f75ac\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"2989bf67498aebfe\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e573cd051cac04ad\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"4bfd4d159d4d7975\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"3eb032074a23006a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"95d1a37d40593b47\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"526f4541fd8c7a93\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"9d5dd7d8cb2ede84\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"1e1b337a4e1922b9\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"64f60a1df798c704\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"a352f5582fea661f\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"0b662a4cf0dc6425\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"5d4ef9dce4f17291\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"11577084e8464143\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"95dfa9a4050858e8\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"ba6e6cb48d02c3e2\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"97635873dfceca62\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"fbdcb50184becf4c\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"bc69621e328247a2\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"7f8f57893079cfad\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"4acafb2aed2a3d1e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"c9622dc276630907\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"0de638d0e5832a1a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"de844a61850275f5\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"7bea061608d3af31\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"50329185855e065a\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"f1bb565fe83061f0\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"b3dc0c77479612ab\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"53913f36fb33fa07\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"6141b4e5e2887bcf\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"b7744f76955d8e7a\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"36f5f4938b987306\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"c69bf38cb93a89c6\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"7f04507b2c8bfa27\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"ce4fdae4f1a370b7\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"1850a3912508768d\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"dd1ca2b27112bcb1\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"33146cadb0639d9f\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"14f1ab55a7326dbb\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"3530c4497fa3a752\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"121407ed2ab39eb9\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"813fb826ae556665\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"14dcd110473b9ddd\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"89e800452b913429\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d4deb30d12a4951f\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"be7ae6b4d46c048c\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"5906eff3dcbda62e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"23e192b6dc566052\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"3c4158fce92ec5e7\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"b0b567665603aa36\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"403b00ec9275aef7\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"594d6ea001798f4b\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"3529c995e4c89a47\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"7f751e8486997073\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e1590f68469c0327\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"4af33cf2141b37ce\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"d9f5d084e321c6b8\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"c366a36d65aa883b\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"c47fccd395858de0\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"7bbd053c6ae7eb9d\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"f4766042bbfa492f\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"ed969b7d58775392\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"0a60bad23650d10b\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"7fde74ce6d259326\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"9d82f4f32c05339f\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"f4914b83a4c2fbdd\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"cae85e530e976cb6\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"52afe3d4a94ed9d3\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"7a85dd5074df4a4b\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"38f396128981ebbc\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"611af0c0bf99e282\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"f2dd0fb73d635566\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"ed4a4e501d2c917e\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"882837fc903da7b2\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"475526badc455c68\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"2c51dfa058366732\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"cc54119923f9ad6c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"49aa3a2f8e3e22c2\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"71ac1f04ca3e9b91\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"8aab9f352d8d3857\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"ddd0c4b9ef3b6485\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"f6cc66365b3b75eb\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"d5ff7d334877fb12\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"12f496adc8cd9b9a\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"1e353b9c787d1086\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"767039ce75554c4e\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"ecbd495ef5990f6e\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"cdd85b92bbbf3891\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"8f8679ec9030d944\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"6d525aef1f3a7b65\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"13b0283423d6af9c\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"54baad62b3448f25\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"a761d92bc5895419\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"271008ac342a151e\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"0f7c9a8bf3c63f5c\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"1615f640051d9067\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"bedc8b6d913ab89a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"519c4fe2732281f9\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"baa8ee537fdbe8c0\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d1d24124b028268b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"2a73a4bb72b1cb0f\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"fa92671d6cd698a3\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"31c6e2b7124fb013\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"5da5c5cf3c89d99b\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"9fe64e9b18d8b1fb\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"3f462d80ea3fbfaf\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"a170742ae829b553\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"e9c0daa539b1189b\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"c2a8d8b730e6a85e\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"63fa04d768d77384\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"5b394c5df59737cc\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"52cea78ed812f848\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"3836409781eddfc7\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7b02569401aec94d\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"64addbcc810d246c\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"c97d031d9d6e6528\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"1440f65df993e58b\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"3ec100541c76aed0\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"8a7c79f8ea36bb1c\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"4c699f571ad868a4\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"56f202bbbcd11ebe\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"12c3642ae23a826d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"ec93a2b0a94c9b41\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"24414e6f0c5ddc9c\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"29275fdd430052b7\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"be22ed8e5f133d73\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"e002614ad63bc385\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"c94ab869724a3c84\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"0680fa58c18f5445\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"90e31b4afb132b37\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"322e10bfff4eb0e0\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"6bdf55d185d54155\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"d89c7453c1747bb5\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"bbeefca46d74cac3\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"7d39a62d8bd8d45d\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"f99fe0016583538d\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"5d43c9caf2d74335\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"86f9a7a9f17d87c4\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"7d855e99d4a64d7b\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"bcdece148d9b5c44\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"c45ee6743e7766f6\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"5c61316775fb3deb\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"88c60fb2a2477223\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"74296337152e6781\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"2f68800236d4b94e\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"33a62dd40bba3479\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"3e748e7680a785e9\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"3f056dc3c51896c1\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"e8177def7980d081\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"00ddf975b29354e0\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"427c6bcca553e47b\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"81e00203f04ecec1\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"3ba760cfac96e41c\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"2e8bcf0e1aec8873\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"2acc6dc394fc7a71\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"d641edc012151673\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"97a17e6edc681755\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"eb366429d4e41cb9\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"e4c20c3b313e34c5\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"aab157cdb92cbf35\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"ed675467389468b6\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"6edee47a6e24ee22\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"3bcd223d9650938b\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"a60b53fcb7d8e5ed\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"c8c3a57c50d57bbb\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"dd7657959e2fc602\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"4c064729b14709e4\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"ceab9b5a41076f2a\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"33bca0e7a74303aa\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"07ba20286713a793\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"5b0df3c32aafe9cf\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"94d23e01c4164f4b\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"6b3fb02ac25fd9fa\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"c9d8bfa4cb2346df\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"bce7c404088dab79\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"ac98f69d5fe635b1\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"87bfae7f56cc1c93\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"74be63769e9d12e6\",\"/knowledge-medium/src/plugins/geo/index.js\":\"7e37ce09f16c9dd8\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"42970fb0c604ae37\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"7725a1aae8f001e8\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"7560a7f8845ad0ef\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"1cd543d0ac8935a0\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"7d735bc04b4ffc92\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"60ae5726cb072fa7\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"330054a62686d080\",\"/knowledge-medium/src/plugins/geo/query.js\":\"6386b1adb3b9a5fd\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"245938e8119d905d\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5a1a09faa6278b69\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"448520a50be93a2b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d175340a24848c3c\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"cb7a3d9b7f0bf61a\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"9b3cd5ab9373ec8f\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"dfa05e131dd9713d\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"be64ad3e98e24922\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"419e73f54ef81c09\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e79e37198825e78e\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"1ccb267c8e319ece\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"34f49e3a43023ebc\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"e507fdbf1e0a9d95\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"71a8eb031b1904ae\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"f5198382267f160d\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"a93817a9f21512c6\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"d9baa749ac25efb8\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"858341f21810756f\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"d6b8a2d1b0b6441c\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"2c935b7c124af692\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"e41fbb24ef0d06a0\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"0913bf44c87ca2d2\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"7252cbc73a83263c\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"507e27b1d218a90e\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"1f4ae790dda1856e\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"3837fa088c8d5178\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"8c81fd0fc0a807e8\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"56718ea4a27c7186\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"3d9bfa2cadcbd2d5\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"fb89528c86666ca3\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"a70fa4c0478a9172\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"f29be38005c82740\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"0c3615cbc7cb2041\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"c415f0acc2059ba0\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"a4e4e0ae788ed9a5\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"3aadffc02cfb3cf4\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"b700c49adc48800a\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"adf582515729f334\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1ed2f98cec943728\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"3483c5544901a4fd\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"38b1a6a2b113aa84\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"6504bfea4b3cb8ff\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"eec81d9ec85725bd\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"25418d7a8e13d59c\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"461fd3c43bd42196\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"19e1f8a21d3007f6\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"b1a5f58c3a63f136\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"fea98f663669eb5a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"0e3c53c997c05f03\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"ec2562e08e63409d\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"b63cc0bce58b5e83\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"82ad7b6e7a839252\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"4c725bc6b41c3d87\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"106c05b464b396f3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"7fcc56ec493698e8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"690b86a3e4283f58\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"13409b9f60bc5d00\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"677930eb354829ab\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"015b8e3668495187\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"095bfca99cb024fc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"1f8e20f6a67b7079\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a0b3f068794833d2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"6bc1feaf66e3b2b0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"c316dfacdca5b358\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"ea6e3f3ef30a9641\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"5ef69851f71887a0\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"4ed4f2164dee491a\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"d3df8c449c0ea7c9\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"12de8c1c5b9d6c4c\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"b7638718d70feb3e\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"e892f92f5635bafa\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"8f313be101e6ce21\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"e436da34cc2bce7f\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"0b4c2d42fa2c4e50\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"045e53d9a4af40c9\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"b73f3b46de942449\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"d13215f67db63c5f\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"63efd33ae45c2b22\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"c5da70fa2fa03ee5\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"5973a1507112caef\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"96e3a2fba9656831\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"d16ff6416657aabd\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"888f36fccd5dc198\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"afb661c086282376\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"513de6ee7e7caf44\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"3363dc8bf0049495\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"becb4c180724bd2c\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"2ac5e528d3a309dc\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"ee2b9f9d7edda28c\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"0716a504e03e3754\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"5506c4f31cb3d30d\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"ba6121cab6c2ad9b\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"7672ff10dcc03a3f\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"5043fa4f2c0ad6ea\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"5847f9857b66b726\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"3ff0bfa48daae99f\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"8f2e06bde36e269c\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"74c4b33ef222201e\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"f5d457481530fdf2\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"aeeb630d3bcfa682\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"cb5a53356fc77110\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f562a5e5d97ad814\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"023c61e5ec3ff63b\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"40001bff955f668a\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"d2ec5dad951b3af3\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"ca36e4402929690a\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"bd9b891e19af1d31\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"e0fb4a6c605b3895\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"e9dbdd2358c24103\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"61b43b09d6d8d113\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"5c3d3dcc47ce8411\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"479c54219f8ab717\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"fc9eccbd6daf7ed8\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"7757e9b46509559f\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"051a35175acb409c\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"77bac63ddd7789cc\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"ec0e883775cb8b4a\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"913c8e61561cedda\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"70dffe844d1b3358\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"76cd2a17a408272e\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"56184e852a1669fc\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"760c98c27731745d\",\"/knowledge-medium/src/plugins/recents/index.js\":\"12129bda6ce8af90\",\"/knowledge-medium/src/plugins/recents/target.js\":\"8536f32889d7e685\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"5d62ec13e42efff0\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"22772f0138971e78\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"6dc10bcba7c45d5e\",\"/knowledge-medium/src/plugins/references/index.js\":\"d57a367d5e4654f7\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"e7c2762166eab2cd\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"b15bb336c4d7936d\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"0659d4a14290abb5\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"c8779ea7ed5f3904\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"b14c664dd5e11cec\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"4ff8ff87ec602fb9\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"01a7ddacdec18848\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a71d87dff93edb66\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c407dbe79af47b12\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"9f3be44f48e79043\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"562f054f9f9ece1f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"79993c685abc1f44\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"9dc4206ce03bb0b8\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"7c393a2e87379e24\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"9d9c6a07038c7ccb\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"58a8fae61aee80b6\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"3c7eda57112e70c0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"9e0c8362d61ce39d\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"99e0c7f441fcf688\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"ca73fa0f19d3b419\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"35528e9abbc158dc\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"bae9c76252f63c05\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"99c4ca00e6a0c8f6\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"0726842f3ad769f3\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"bc3019157e2aaee5\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"40826b3e4b8b493d\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"af500054837fd1b7\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"d844dc8507ef1a08\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"8be851844f72f270\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"52e890c434877b1f\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"9b9fe622307ea9c1\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"cfafec882059adb2\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"36c69aba1025009f\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"53b728d390e5fa86\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"613a34a4fc1b44fd\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"d01afd1f37ebde6a\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"23224534dfc5b288\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"9ae1b5d508eaf124\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"55c102052573d51e\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ed81794d47bb8474\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"0092cd7ccb1cd9c0\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"c0df1938854682d8\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"414877fba1ad2739\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"73f74dba008d6670\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"4b74ad3290f90677\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"da8f906fb1f1ae74\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"9969d06539a89958\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"002d3d21cb335dc0\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"5b8efa1fad95c765\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"e00133a6b9955310\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"2e6dc5f6fa46d2ae\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"248175c7db5d59d0\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"efdcecdad3efd617\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"93ec5e052aad509f\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"4343f0a0f6f72709\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"a826235064c8b152\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"a64b1ea63e206eb7\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"2de8d136fce04204\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"194200e3e5e7b990\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"c833f28f0a28d48f\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"ee55f78d41c73aac\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"03ab8431665e6592\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"eae5d0969087982b\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"6e797d99b7bec484\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"c0d04b3108ae2b46\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"66842d9ccc19e0cf\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"88867f6f401f1701\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"9997ed427423a87e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"bb1ddd34c54c4107\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"229b69e6cc0eb162\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4fc44cad186484e9\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"1b04692d3935d148\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"1d7d5244627ddbad\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"08d4bbb54cee0ea5\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"a1808f0e75f4f2e2\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"40d1e42769a4b819\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"c829f30c3f4ea9ad\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"085544f396ef6871\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"677acc4b22a20301\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"cdabd2e18745a32b\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"c8304f7be46cdaa7\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"3c220844d6902472\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"608b392f14169c65\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"486409e8c4d11e24\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"42d1308ad360db47\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"60fb0bb20bdb054f\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"46ce7583c2f25705\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"ba4c4d27ecad6f3c\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"19cb1cba376e399f\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"2b9d32b7e73dedaf\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"0f163d59ff53857b\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"a33a1d3e75dd27f0\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"ebd3f6a01207ce95\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"326045eb266080ea\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"5641ac4ae911e7dc\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"632105cc84818e8a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"062141471d1833e7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"4f1ae457e7f6a316\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"67c84f7a1fd1e92c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"da6439c664ec40d1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"eca1794130378ae9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"d9a3a10f53dd4098\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"81e4499d4b738f86\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"07f8f5b092b015fb\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"67458ecd20bac0ce\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"e1cf3952ed5a676e\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"0513aff4baa4ef02\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"75a83351f53507df\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"05bf8d017e6d87c1\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"5acf961f51f99d24\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"acef299fcc74792d\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"ab58922000eca45b\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"44f9b6fb99e3301b\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"96c857e8eaa19c9e\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"9752b0fa24eecef3\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"47de95a608de961e\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"e43b989ee5f4c0c9\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"671fac3c289c5b16\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"1aa80df234e81f17\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"bb7f28389750d97b\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"34ca21b29817285f\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"06fe3be7348111cf\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"ee42ab5cce506c6c\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"e6244a2ec7464945\",\"/knowledge-medium/src/plugins/tables/index.js\":\"1216992725e00a75\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"07b5bca4e5d7924c\",\"/knowledge-medium/src/plugins/tables/model.js\":\"6a8a78fd30a3057f\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"92fb30988900a765\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"ccf6ab597ec459f6\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"69213e0668d8aeca\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"5e5590085c4985ab\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"57b67cf1fa530569\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"d8b3b1946ca5ea99\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"c8b08fcb3609a324\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"a40598be6a73810f\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"4350be923d41d992\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"5eb72d0ea82d78bb\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"1d80dd406e79a4fb\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"4eb94868068eae1d\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"1d61bfe8183f19c3\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"cec50f8ed3a4a2df\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"a088f24f99699d77\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"b05432dc02786229\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"4c4050fd76b58765\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"b209fcd3d47ebb06\",\"/knowledge-medium/src/plugins/todo/index.js\":\"11ca23fd6c70b26f\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"9b17fc390d337679\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"5072e40e1f7d2471\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"d229d2680e5aa695\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"66536fc9d4bf4a30\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"d86f4ed0ebae4822\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"017cee1ba81b0a18\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"3e3a49242436a680\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"7b007e8e7653179a\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"a2e294fa6adf307e\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"53abd4c085632868\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"aa387c316e112a85\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"39487a6c65043099\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"0304334694e2071b\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"e664f122f59a67d1\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"d1b404ccf5f7c0dc\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"555d2f7fbd47483c\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"d01f63c99c1445ed\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"4ac8096f26500d13\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"63ee0343937acd61\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"98e6bb862dba8b08\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"df0e5af583869841\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"624b628609893b2c\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"45710111d3acb228\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"9c0d33bd78230d05\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"27abba8875a3c14a\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"83955e1d40a78628\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"f13b9dff1ff1a528\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"7769f4a1f2bd23f6\",\"/knowledge-medium/src/registerServiceWorker.js\":\"f5360dfd424cf926\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"a6db0993f4ef1db8\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"82992344da487508\",\"/knowledge-medium/src/services/authStorage.js\":\"32b7d1a5ab6c1c4d\",\"/knowledge-medium/src/services/powersync.js\":\"49794017e30afe85\",\"/knowledge-medium/src/services/supabase.js\":\"4f23674a5cdc644a\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"98c6ce4a6126d8cf\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"529d805ba1eb3417\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"7b5f6cc254dd83de\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"67d68beed500cee5\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"27149ddd49784cf2\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"607ba875c30866c3\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"75a4600548c0a780\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"bd49fa06adee366c\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"f6556e9bc51cf46d\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"277216f3edddf284\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"44a4c5d34437d701\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"c45941ca0d49ddeb\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"82142e98f2f7179b\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"681d3965df6d2b8d\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"667a83b8fde4e354\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"0afae62a366d37f1\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"d6ea085386776fb0\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"d426e36d4fe88361\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"c250013619fc4cdd\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"a1a3c4d728182e45\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"1b9d94d3b43d62f1\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"2e0b001ddcff6409\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"2e0886a4634f5a1d\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"8f49aa99c8071691\",\"/knowledge-medium/src/shortcuts/types.js\":\"306e81de712fa3ca\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"037189ec5194b491\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"89f4c4e8149e04e4\",\"/knowledge-medium/src/shortcuts/utils.js\":\"258af91ba2618745\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"4e303e99035304e1\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"9f9406535677933f\",\"/knowledge-medium/src/sync/byteTransform.js\":\"f3efe628b9935f46\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"94a56713130e045b\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"16044e44e0d0e294\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"ce04460eb4003b8a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"34f07c4638d8aca5\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"111e92cd2d678642\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"177b4e6f7ddb9e29\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"17c3e741dcc5f127\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2e6f9bdfa2eb48cf\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"4c4a1dd5956e124c\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"60f357c5fef5d729\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"b224938db2d804ff\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"667ac14afb377a41\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"3ee8bc8d6f09ee58\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"e805fe806efd43e2\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"d5ab213c990175e6\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"7ec103dd7e20dd3f\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"647562a9b1c638f7\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"3d7e18008ca599bd\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"09f3eb091c4857b8\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"89ae56510cf25d16\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"fefb31e31cc01f6a\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"daa5e9b3c456d62e\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"2488de165bffcc35\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"d666e33f31da652b\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"a425cb0169affd16\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"0e7e589d855e78cc\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"0a804ac19379834a\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"5b4fc1d795b812ce\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"5431d169949ea09b\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"0aff35fc4578f66e\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"93c64b86f1260943\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"416c7f9b7328f3e4\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"70ea52806f036929\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"bd1a5b47a7a766d9\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"dad97a23f01e76ca\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"1581d028f7961deb\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d53c3bd7f93cc85c\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"6bad474c265dcd97\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"3b4ff7ae168a4d8d\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"a386de65dfa0ea9c\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"f6c6d54bbdd42e93\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"eb34fd50c97e2412\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"b6d7e1eaf78591c9\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"da9454a0681e54ff\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"b2d723bcd4754eba\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"dae939bd5ed207f5\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"c3cb9ec13c48ead1\",\"/knowledge-medium/src/sync/transform.js\":\"844f6aeabf88fadf\",\"/knowledge-medium/src/themeBootDefaults.js\":\"43a2f23d1e6be61f\",\"/knowledge-medium/src/types.js\":\"f3c9dbf58147ec0e\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"5fa8e511cbd59df0\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"ec61d255fc192455\",\"/knowledge-medium/src/utils/array.js\":\"2e0bed61288baa0d\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"fc6f567caa50a569\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"7f34a61fe175ec27\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"eca29e75676c9477\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"ab643cf326835fbd\",\"/knowledge-medium/src/utils/callbackSet.js\":\"fed5d23f94d817bb\",\"/knowledge-medium/src/utils/clientId.js\":\"d7d4bc93d8fc6373\",\"/knowledge-medium/src/utils/codemirror.js\":\"020aca1d3d936be5\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"fceda726573ca835\",\"/knowledge-medium/src/utils/copy.js\":\"42aa5dc8b1568299\",\"/knowledge-medium/src/utils/dailyPage.js\":\"3a175f26a064fbc1\",\"/knowledge-medium/src/utils/dbForensics.js\":\"bc407d476efeea0e\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"0eaf1c6b0b91842d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"a4c046d20658dfad\",\"/knowledge-medium/src/utils/dialogs.js\":\"e2af932680b1e38f\",\"/knowledge-medium/src/utils/dom.js\":\"07999f33f4a26bda\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"487ab522179317f4\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"0b39f24c7c1e11c3\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"c7b5d3023265fc59\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"1caab48b4b6e6825\",\"/knowledge-medium/src/utils/flipSlide.js\":\"50943c6b7e139b12\",\"/knowledge-medium/src/utils/fnv1a.js\":\"ad390e76cc950fb5\",\"/knowledge-medium/src/utils/formatBytes.js\":\"648d3c8d8ad933b5\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"e02cfda635567186\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"b0dc43e4e332c829\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"756d2975e866fe50\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"e812afac98ffdcba\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"aa03d529e0b4f76c\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"748cd83c4101ba97\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"7d98a44106f0a73b\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"12bd05b9ece68bb7\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"93e73e1e6070e8bc\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"7ddaab702bb326a5\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"262f60162d947dfb\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"c269a27735be49fd\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"f63d3fd7cd63f1e1\",\"/knowledge-medium/src/utils/markdownParser.js\":\"023f92d86606800b\",\"/knowledge-medium/src/utils/memoize.js\":\"a6f40dcd5ca0291a\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"99158648964ebd0e\",\"/knowledge-medium/src/utils/nameList.js\":\"3350f085e193266b\",\"/knowledge-medium/src/utils/navigation.js\":\"73dcb152581fa7c0\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"cce1726631fca52c\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"beaeca87f89b78a5\",\"/knowledge-medium/src/utils/panelClearance.js\":\"e4c90c7ba775e6f3\",\"/knowledge-medium/src/utils/panelHistory.js\":\"b6830f5af4fe8802\",\"/knowledge-medium/src/utils/panelLanes.js\":\"d79c0e48774fb9fa\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"71ba9ea284ef0402\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"5a9781e04aa6a25b\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"0c39302406b097e8\",\"/knowledge-medium/src/utils/platform.js\":\"1c479edf59fb2fb7\",\"/knowledge-medium/src/utils/pluralize.js\":\"677893f9eceaad2c\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"e53c63e113e61160\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"833d6bc99ed93918\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"826b34ead079eebd\",\"/knowledge-medium/src/utils/react.js\":\"f1812ffe3d2cdf93\",\"/knowledge-medium/src/utils/relativeDate.js\":\"b6b252dcca54d15a\",\"/knowledge-medium/src/utils/relativeTime.js\":\"4c0f7d9ab3d92ba9\",\"/knowledge-medium/src/utils/renderScope.js\":\"11b6cc6d9745b46f\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"8a80e7f355544bc8\",\"/knowledge-medium/src/utils/routing.js\":\"4ec2eed14060013a\",\"/knowledge-medium/src/utils/safeMode.js\":\"ca238c84f18dff00\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"7cc81ea62b3e0d62\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"cd3f23f0eab74bec\",\"/knowledge-medium/src/utils/selection.js\":\"62ee00b845b3741f\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"bd9f576c81e0d294\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"c53d70bbf7c7ac45\",\"/knowledge-medium/src/utils/state.js\":\"7353d8e414a99a59\",\"/knowledge-medium/src/utils/string.js\":\"7bc0c7f583d9b6e8\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"f6ceaffe15e6e7e6\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"28400e81e35cb0fd\",\"/knowledge-medium/src/utils/toast.js\":\"e3c42929c8ca4940\",\"/knowledge-medium/src/utils/toggleStore.js\":\"d8e78c07eaf9ed25\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"d3ad3b41ad14c238\",\"/knowledge-medium/src/utils/userActivity.js\":\"0f19e5a1e4dca9c6\",\"/knowledge-medium/src/utils/viewTransition.js\":\"e3fbce89fe5a03a5\",\"/knowledge-medium/src/utils/viewport.js\":\"47b91777a933602d\",\"/knowledge-medium/src/utils/webLock.js\":\"5f8ddd8734368bee\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"4d623c5b2d634020\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"ecf277c220b5c7b5\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"2e25cb6ee2529ccf\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"895d596a7ca64269\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"f31a59210879530c\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"15efae9f134c7e1d\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b8a5ea6739b27c1b\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"252e81242fd88625\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"299510ae286451f7\",\"/knowledge-medium/src/vendor/react-dom.js\":\"971972a53cffbb43\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"f09e439af7bf1a71\",\"/knowledge-medium/src/vendor/react.js\":\"73389f74192d9685\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "b14048888334-5a2cceb4",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"868acf4d405efd9b\",\"/knowledge-medium/index.html\":\"868acf4d405efd9b\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-4nJ8waCm.js\":\"a825247137a2a212\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"ff5200db1760a07a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BeN2-ksq.js\":\"4b66d04570dcb014\",\"/knowledge-medium/chunks/FacadeVFS-CvJJTXoB.js\":\"684c66a9d8c9a0ee\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DY9irspO.js\":\"7172a3444dc78a8e\",\"/knowledge-medium/chunks/MemoryVFS-D_SdOZru.js\":\"9c11ab1b700e84b8\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BLwnmVox.js\":\"48b486c6da61a8ee\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CG_jD1Kn.js\":\"92fa29dbd640ba34\",\"/knowledge-medium/chunks/Preview-B3yXVAzg.js\":\"cb5030eb324efd85\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-q_1XO2p6.js\":\"40de46164f3bd11b\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-B14_KQrc.js\":\"d2a33f941b4ad693\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-COeSwkXA.js\":\"1d350ec9285be68a\",\"/knowledge-medium/chunks/freezeExtensionImports-D0uTQoCt.js\":\"185d8750132607d4\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-7-NICJIS.js\":\"f49c6a1784d487c4\",\"/knowledge-medium/chunks/react-B9YXq6Cy.js\":\"bdfccae1353934ef\",\"/knowledge-medium/chunks/react-Bnr0roCn.js\":\"008c52e56522cc09\",\"/knowledge-medium/chunks/react-Bo7W5cct.js\":\"010de8126264ff46\",\"/knowledge-medium/chunks/react-C8Y6YRAt.js\":\"e3ccab96fa1c3587\",\"/knowledge-medium/chunks/react-D2t2zr_C.js\":\"128b2ca616538d79\",\"/knowledge-medium/chunks/react-GWzbdNZz.js\":\"8890f71f0c3ab9e6\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-w8jL6PrM.js\":\"03c27f42998192d3\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CH8iSB36.js\":\"67f25d25985a8747\",\"/knowledge-medium/chunks/react-dom-server.edge.production-_gJawqm3.js\":\"3734753e04155381\",\"/knowledge-medium/chunks/react-rAe599jW.js\":\"84db22165d133765\",\"/knowledge-medium/chunks/server.browser-VihTXAhh.js\":\"87e20f1ba96d534f\",\"/knowledge-medium/chunks/textarea-CGfEdQyj.js\":\"2aa5059441701ae7\",\"/knowledge-medium/chunks/ui-CkBIcFhP.js\":\"831d259c4889f116\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"8260209ef1ff56bc\",\"/knowledge-medium/src/appUpdate.js\":\"b4784a274cb14b4f\",\"/knowledge-medium/src/appVersion.js\":\"3e11eb4dd5666f97\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"c03de8f472787ed7\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"c62e768427169578\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"834f47e8520c22fd\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"fd74903770543c98\",\"/knowledge-medium/src/components/BlockComponent.js\":\"3889e4a2a228fbf3\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"32c65e6a8a5272a4\",\"/knowledge-medium/src/components/BlockEditor.js\":\"7c8aa52cbaf591d3\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"7d5cea5ca5345c12\",\"/knowledge-medium/src/components/BlockProperties.js\":\"fa0a064b924d315b\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"2487e608144c78de\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"dfa64ec3cdf33360\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"bbace437a99eeb57\",\"/knowledge-medium/src/components/DividerHandle.js\":\"95f628ee6b131700\",\"/knowledge-medium/src/components/DraftEditor.js\":\"ee4e70b7fbc28099\",\"/knowledge-medium/src/components/GutterPill.js\":\"579b7d1f090c2995\",\"/knowledge-medium/src/components/Header.js\":\"81b359a41cb5b7ad\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"ad3059d7b2baf256\",\"/knowledge-medium/src/components/Login.js\":\"178c2096cfe521f7\",\"/knowledge-medium/src/components/SourceReview.js\":\"6a593778d9602adf\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"6514cf6e47750c06\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"6c6d5d7a5d41c542\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"d70b7a70d4c9b47f\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"10344cb4805f8cf1\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"14deddb2fd94e3d4\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"d27ec656dacc6a7a\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"d511651930c48ce9\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"69bbb712190b4d76\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"655ff596d21c246e\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"99e58cb81178a9ce\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"44e561aee6f54a92\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"353c5355e229e4a9\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"2cc2c794564bfb96\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"7d5a25f8262274a9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"22ae1337426dab03\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"58d4bb7a1f396f8a\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"83abea104b71c1c9\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"7855b1365863b768\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"a7b9d191b3465984\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"7eb24d3bad5aa437\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"dc65138dd2de8b74\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"19b61a42bc65501a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"e7562bc56678e6d0\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a6e63e68659c0ef8\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"a52310d04057987c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"041fc1d1f34c29d1\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"8e282d2c308bb266\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"40486990a2e2ec14\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"e663b392921104f7\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"14bb8deba81fa94d\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"0ab8aaa7a31951d8\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"199764a5c18f0afc\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"7efc4b0be0b6472b\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"04c5c18c9d22c0c0\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"db3feffe260090a6\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"1dd3ecbab1f199eb\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"5f1fa25e59bd895c\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"1522428dce193cc1\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"985be4627f7f861f\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"7b29a288e32e05ec\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"d36477f2bad8cfcf\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"fc17a64a50c9a0ff\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"4753b846015628c0\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"29a95eef44fda1c7\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"eed480b9fff8c2a1\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"a8285f4197bad490\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"ef1d0ab7e0345aaf\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"3a3017084e86524d\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"2287b2b86a0ad5f8\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"4e33f6073fbc6f78\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"17841a39627261d3\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"aca0de8f9b94b30b\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"ff4b0d5623bdc749\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"23426ff5d7878e71\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"221fd6151548be46\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"11135a26d6b35c81\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"c08031373320e840\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"785c1849c5520aed\",\"/knowledge-medium/src/components/ui/button.js\":\"a345191af0379e99\",\"/knowledge-medium/src/components/ui/card.js\":\"e7a90c1f0d16b3b5\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"12825932927e9da7\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"d834fd1d8bc1adde\",\"/knowledge-medium/src/components/ui/command.js\":\"47607db1e248b1be\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"c678b5fb91b2cecf\",\"/knowledge-medium/src/components/ui/dialog.js\":\"5d8d0fee6f1d2126\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"c7e01999802be8c0\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"d105a6f031405a27\",\"/knowledge-medium/src/components/ui/index.js\":\"6906b0a195caf031\",\"/knowledge-medium/src/components/ui/input.js\":\"70fd31c889725c01\",\"/knowledge-medium/src/components/ui/kbd.js\":\"2b7a134520a65494\",\"/knowledge-medium/src/components/ui/label.js\":\"02f5ab6f37b4b224\",\"/knowledge-medium/src/components/ui/textarea.js\":\"309d7e510085fec5\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"1e1c791cd3d9bb3b\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"e5bc57404d7ae151\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"7ee62cf25ff65ed0\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"befc0dfde4088bb9\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"88cac8de06474690\",\"/knowledge-medium/src/components/util/error.js\":\"3832574ddcd452f7\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"ca2c8f1dc76b3851\",\"/knowledge-medium/src/components/util/suspense.js\":\"e0757b2b28a6cba5\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"50e23719a6a6bc78\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"b439894158792790\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"b88e1453a3b1a3b3\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"05bdc4d73f4feb65\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"0f5021346984eee1\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"8b062cb3d0e9bf5b\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"c97fa83fc42a7cf5\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"9fef257d7db25571\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"c9522e2bd375dabb\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"e1b59cbd49cbc374\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ab96800a46a9d193\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"d3b35ed8ef7055a9\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"056b05b85bf4b367\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"a7f978200f7af201\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"649aaaae58cbd530\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"5164a1d65e57f478\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"60a7aca41b51552e\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"b45a9eb5a96d19a6\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"678ba5845e5175e3\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"57bbec0acd801314\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"2f94e727a1a0c3ab\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"52d538c9fe073c77\",\"/knowledge-medium/src/context/block.js\":\"659f04a1877d1406\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"7c3865afe754c0e6\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"046ce1e6e148d6d0\",\"/knowledge-medium/src/context/repo.js\":\"191d53c45cfc548e\",\"/knowledge-medium/src/data/aliasClaim.js\":\"67f7270a1a63aeee\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"89a5b62926e99af1\",\"/knowledge-medium/src/data/api/blockData.js\":\"7a33002c867f9d8c\",\"/knowledge-medium/src/data/api/blockType.js\":\"67e6781f7f9ab672\",\"/knowledge-medium/src/data/api/changeScope.js\":\"59eec6dc883937eb\",\"/knowledge-medium/src/data/api/codecs.js\":\"c1832e56e831a9d3\",\"/knowledge-medium/src/data/api/derivedData.js\":\"f6316adfd6d313a3\",\"/knowledge-medium/src/data/api/errors.js\":\"51546c30035132b5\",\"/knowledge-medium/src/data/api/events.js\":\"3361f360d28520df\",\"/knowledge-medium/src/data/api/handle.js\":\"789f823817415c90\",\"/knowledge-medium/src/data/api/index.js\":\"8f6fb4c7d742573b\",\"/knowledge-medium/src/data/api/mutator.js\":\"5e7c168adbeb2065\",\"/knowledge-medium/src/data/api/processor.js\":\"1b3c2f10580958a9\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"81ab18cd03f37bdb\",\"/knowledge-medium/src/data/api/query.js\":\"c8482780c6dd4c07\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"17668f81eedc7697\",\"/knowledge-medium/src/data/api/schema.js\":\"789f823817415c90\",\"/knowledge-medium/src/data/api/tx.js\":\"789f823817415c90\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"7958b75eda159b3d\",\"/knowledge-medium/src/data/api/user.js\":\"109a7401f2d9196a\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"c79b03597cbd448f\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"d5e11f6ea840fd19\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"3eac1b58d0d93e7d\",\"/knowledge-medium/src/data/block.js\":\"308344831a49e567\",\"/knowledge-medium/src/data/blockCache.js\":\"fd61529c0d15dfdc\",\"/knowledge-medium/src/data/blockId.js\":\"f473ba7d2475f209\",\"/knowledge-medium/src/data/blockLiveness.js\":\"932325f8633bbad9\",\"/knowledge-medium/src/data/blockMerge.js\":\"127e70cc04fcbd51\",\"/knowledge-medium/src/data/blockSchema.js\":\"c4b360775d3a93b7\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"a0daad8d1497e6a2\",\"/knowledge-medium/src/data/blockTypes.js\":\"a5f96397ce3de656\",\"/knowledge-medium/src/data/childrenView.js\":\"cea52c2301afcec5\",\"/knowledge-medium/src/data/clientContext.js\":\"7bb05f357b1a5bfe\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"f7757645b0e55559\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"e22a7835e9a78df2\",\"/knowledge-medium/src/data/derivedIds.js\":\"1bba29aac41bb27b\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"6cb5ae4d93c8ee4c\",\"/knowledge-medium/src/data/facetBridge.js\":\"03e4e8fe57ecda36\",\"/knowledge-medium/src/data/facets.js\":\"36016937ce984014\",\"/knowledge-medium/src/data/globalState.js\":\"9630445829d92204\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"aa8432f9649e60e3\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"0e4a27b40323ab2c\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"581f3ff57dd4156b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"3e9309db7ac54280\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"f7243dcf8d4cd3d9\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"146148da6514601c\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"a2607f86a5ef23ae\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"a443be6b7fa6536b\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"3efbb9ccc8062a3e\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"c0cffd34be5e0762\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"afd6a9f2fc70a4a9\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"cead1a84a601415f\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"cfb557f22b687131\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"c0f0cb9b7eccca27\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"b7bc669df0cc8a74\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"673d247f7272a30a\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"51208e286c5560d2\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"cf424fc0a23fbe17\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"735a44513c286aa0\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"0f49e157b073ee53\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"b5b8676091d2da9e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"c1f53d54d862d19b\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"05cb5ddbd1c25a70\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"32ca1ae90c68277b\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"daaacb988d5501d9\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"1aa5fb83ac2e6e23\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"e42fd804a0a89d92\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"7bc5c48ccfc62bb4\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"f964b1d42225e6ca\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"053a136b8926959e\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"d618f65af4cb874e\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"bf73c337d496b899\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"bb1bd360214bec57\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"6f456b0c55e23809\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"4d8e0b0efe2dc1a6\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"5d96751c1c6cf1d3\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"0bb12c29abcb9e3a\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9b0d75f7aa8be61a\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"d2fef9bcc56a6361\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"fa0cb4af72c05960\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"450986dd7562fab3\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"d4f12f31260bbae4\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"9ed5904344483eb2\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"cddb1e7a2de4163a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"0e9195ccde8fdce6\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"1a8a7c713344c983\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"9d8156267722ca2e\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"32a8f9cf31a4ae34\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"b6878ddd862c7910\",\"/knowledge-medium/src/data/invalidation.js\":\"b39793e6a0c2425a\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"e48fb79805333d23\",\"/knowledge-medium/src/data/kernelPage.js\":\"642c9101e1910b3d\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"a43135a4e9f652f4\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"7a15b4ddfcaa3b5e\",\"/knowledge-medium/src/data/localDbStorage.js\":\"509ac8b95595b624\",\"/knowledge-medium/src/data/localDbVfs.js\":\"15ea850b46815320\",\"/knowledge-medium/src/data/localSchema.js\":\"df28032be63af45f\",\"/knowledge-medium/src/data/maintenance.js\":\"75e12add6873c995\",\"/knowledge-medium/src/data/mergeProperties.js\":\"743f822e56b64e49\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"dc0e7bd50b866775\",\"/knowledge-medium/src/data/migrationsPage.js\":\"6aa4db4e59222787\",\"/knowledge-medium/src/data/mutators.js\":\"45d1f3688604819c\",\"/knowledge-medium/src/data/orderKey.js\":\"a52d94ab5af2d58e\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"48e0b6ae03b6363e\",\"/knowledge-medium/src/data/outlineSurface.js\":\"69b040a2181750f3\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"1ebb31a46333811c\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"3832be9f54898caa\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"95d9e15ea6fc0bc3\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"2bbe7760150679d9\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"ee4496bfddd84917\",\"/knowledge-medium/src/data/properties.js\":\"e1c9039950f97c98\",\"/knowledge-medium/src/data/propertiesPage.js\":\"a4a9d14bc7b3d714\",\"/knowledge-medium/src/data/propertyChildren.js\":\"9aa4f9c4faedf950\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"608ecd504074b974\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"2d15e8d102b8d8e8\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"1c10902c81725f53\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"8f644251b920ce17\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"8c07f0ade857683c\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"dc6cde1e429fb3cc\",\"/knowledge-medium/src/data/propertySeeds.js\":\"396bd40ec92d65fb\",\"/knowledge-medium/src/data/recentsPage.js\":\"2dc787aae417333d\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"582490866bfa9f33\",\"/knowledge-medium/src/data/referenceBlock.js\":\"c746f9eb88f9e7ae\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"75654af77b6e4721\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"582b8a5f0fd3254f\",\"/knowledge-medium/src/data/repo.js\":\"c7ec0c0c6a68f1e5\",\"/knowledge-medium/src/data/repoProvider.js\":\"ac71c3b94a861cf9\",\"/knowledge-medium/src/data/rowProperty.js\":\"d620e58eb76fb234\",\"/knowledge-medium/src/data/searchFilter.js\":\"b7b20cbdac9dd879\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"52726fa65decf277\",\"/knowledge-medium/src/data/stateBlocks.js\":\"cfdb5499c513496a\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"17e6a834facf576d\",\"/knowledge-medium/src/data/structuralInsert.js\":\"511b5fca90d914cf\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"93a5b0e902e8fae1\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"30068ca541394185\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"332be7b67f7cab6d\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"8650bf043764704b\",\"/knowledge-medium/src/data/targets.js\":\"1d374458a9cea645\",\"/knowledge-medium/src/data/typeColors.js\":\"606e4f88522cd4d8\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"83777dc6219a7909\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"2f8a2dd3ea14bafe\",\"/knowledge-medium/src/data/typeExtraction.js\":\"aff9419f974c8c1e\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"835cd9015885da05\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"f9d3bd625052ea55\",\"/knowledge-medium/src/data/typeSeeds.js\":\"082ccef4bb782970\",\"/knowledge-medium/src/data/typeTagger.js\":\"ca7dc850e5bab57b\",\"/knowledge-medium/src/data/typedRecords.js\":\"971180e4eb298df2\",\"/knowledge-medium/src/data/typesPage.js\":\"a650012f20c4a2a3\",\"/knowledge-medium/src/data/userPrefs.js\":\"d3847290e5fe4672\",\"/knowledge-medium/src/data/userSchemasService.js\":\"ca29b84208496a11\",\"/knowledge-medium/src/data/userTypesService.js\":\"478eb27c2cfd4c7c\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"8aa2398a33550e3e\",\"/knowledge-medium/src/data/visibleChildren.js\":\"bcf09d2e67cebde4\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"16612415bfe1dafa\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"8c82a76bcde28984\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"6dd030beb7894aa1\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"66aa6500b7179b10\",\"/knowledge-medium/src/data/workspaces.js\":\"ee98d9d69980deea\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"384df46eeec7f547\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"a835853b47c6a823\",\"/knowledge-medium/src/editor/atTrigger.js\":\"a88276c39827f0a6\",\"/knowledge-medium/src/editor/autocomplete.js\":\"c2c56d43dfadb1a2\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"e532fc974178379c\",\"/knowledge-medium/src/editor/contentFlush.js\":\"8bc43bf75c677b72\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"3b3f36eee1f45283\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"b6f551c5d6f19c5f\",\"/knowledge-medium/src/editor/insertImage.js\":\"f2163486bc834107\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"bc93cf3b72282ffd\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"ca572d9572780a3a\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e9a94093f51ceffd\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"2487a2a7af7aebef\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"16829cfc7dab54f6\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"7cb0961e995fcb99\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"9f0145f7f38078a7\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"61c96e534a6e2f04\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"1b010e3cbf1a326e\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"8cb120ad496da21f\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"17fae8eb8a483742\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"c7b75165d9185d4f\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"e3e4d8c7ad4e5083\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"3f962938e6d0d3d8\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"d213b642b47a75e8\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"a4a6bf4a40f2f2e9\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"d57dc8cf9b361f4d\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"4e1f850d519f5786\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"4b9f465dde9c8437\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"e10eb0c27d84688c\",\"/knowledge-medium/src/extensions/core.js\":\"33ad41a5a2575e7a\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"4558ef1d634fa906\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"96f74642b489cb46\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"115c16679214b2f9\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"7b288dd21755ba32\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"55b6a372c9293826\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"3ca2a53254cf7b64\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"d6a0f6fca9e81884\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"83771038a5789ef0\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"9f081a2150a9d4d3\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"865663d1491a2bfb\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"be36fa547af0b28d\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"36694f1993f60c6f\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"ff6e62e56424ce32\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"7e942061c4d0131d\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"23777a9c8cbf5e33\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"d1debe8900789b5c\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"9f56673574ddb4fb\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"0fe974368ea17fdb\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"79f183f3ff4b2980\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"4b6f344e97085842\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"1448de1046d40129\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"19a944a1f47a1528\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"c3ece323aa5f8fb7\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"5f1a3a4ec6013ddd\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"dd9cfef6ad55d714\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"0c473e174f31aaf1\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"08d7012360e585c1\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"791dfe4a60d35f69\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"71689762f6117cd1\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"5e6b27e90c0225df\",\"/knowledge-medium/src/facets/facet.js\":\"4475b654039fade1\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"d5918a536c636aca\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"bdf83cf8604b8496\",\"/knowledge-medium/src/facets/togglable.js\":\"a3cf8cc12855efca\",\"/knowledge-medium/src/facets/variantFacet.js\":\"2dffac30c38fe334\",\"/knowledge-medium/src/facets/verbFacet.js\":\"cacb1f1f7a89a50f\",\"/knowledge-medium/src/hooks/block.js\":\"8a1f0fd3a2056004\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"79b88089e7ee5598\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"9c21a4792899b74c\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"0d96602a7d6b6d43\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"ddf330825a7bd8b9\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"6223e9bd1a888cab\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"b7c9bd46171fec39\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"f12d656a52a83bfa\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"a5c75c47353340cc\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"f6648dc11f556dbd\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"74129e74f44c5b7c\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"9fb69759f1c84fdc\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"717f2d5d55f1e611\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"e44c879e012528d8\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"fcc725f06883ff6c\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"f06e0785036aff47\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"1ac4f7e17a617f5e\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"c0da06601220709b\",\"/knowledge-medium/src/lib/utils.js\":\"c41384654250e6f8\",\"/knowledge-medium/src/main.js\":\"a65f4f6a59ff12b1\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"c4dae42718e9e2b8\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"e21de8b91d83e936\",\"/knowledge-medium/src/markdown/context.js\":\"37372c8da7a20d4e\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"be7b955fcd3f140b\",\"/knowledge-medium/src/markdown/extensions.js\":\"bec5584b6d9d4d9b\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"17d7f05e7a359b00\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"dfec7f7de531c072\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"db64d5d4243e3b40\",\"/knowledge-medium/src/minimal-editor.js\":\"30f37c80b87f370b\",\"/knowledge-medium/src/paste/armedCut.js\":\"5b1d57b1c01783e8\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"e43b79136d373074\",\"/knowledge-medium/src/paste/clipboard.js\":\"75bfcde12b7c360b\",\"/knowledge-medium/src/paste/decision.js\":\"1a03da1443e68742\",\"/knowledge-medium/src/paste/operations.js\":\"90d5717b8309db76\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"7adc581616892f9c\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"0fffde87f1510bf9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"729037fde30d630c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"0176ad0c25de1e1d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"a4166f9759644dea\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"7670c6ad20e7a713\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"0f88101cbed4037b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"a46ad7655964858f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c401cadcb64a34cf\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"cfaabd65f6b067a8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"f42abde8e95f97dc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"115f8e3da1f4a650\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"4c1791f1893fc2a4\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"4025a28ea938e465\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"047a5da3fa5ddba6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"b2299a3e2bbefc02\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"bcf91e591eace173\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"5a24d90f06869d7f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"48a559eb1df5f20d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"d2a7134ca99e5656\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"37a90f79118345b9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"fb1cb01a6f8b680e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"aa6735a72e4f7fa8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"d849cfbfd32fe9fa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"c9f16cfd47cfb9c7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"0e80f5ccd88eeafe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ddd322181f2c0579\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"84c7d983182e6b8d\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"cb339c75c81ceceb\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"2f766ba818351746\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"d7313131214620a8\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"ccf4f2348f7e2a60\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"79f17b50c155c15c\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"94bc6a05ce450f01\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"c03eca4b2adc46f0\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"b4d71fe5d25e3498\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"19e00a2406615a59\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"2d29ca84861270ce\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"287db759fc2afa9d\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"dbe044656ea7c7bd\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"608c002df341aafa\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"49377ea962f321c7\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"8daf2d3f1f72673a\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"29341fea098f551d\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"b7c51bd67c773c37\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a7b003e596ae51c8\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"1b2b98f9447bc839\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"4b6936db12b3c0ad\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"f266fa2ac9f03f9a\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"869ae42d3b45d8b2\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"c978e40445bf0d63\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"496afef9f6328632\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"85f8c37bb0e7687a\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"5e9a28620b20ad7c\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"c613f69f297774a5\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"87f9b58682b277cc\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"6d3e04ce41073eea\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"cc756fcdd96bcd2b\",\"/knowledge-medium/src/plugins/alias/index.js\":\"bf7f351478ddcd58\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"8da16cbd42acb0b0\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"05f5fcaf836f68a3\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"959d4a1e0ebc341f\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"a908d98b909df41b\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"5c17b12a64e9eb82\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"6fe5922d12ec8039\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"ed5fa23ea158711c\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"bac8c485e1b2b0a6\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"8315b7a740cefe84\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"340fdadb96f848ba\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"be6dcbe5032de261\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"3f1ca138bbdf3ce8\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"bee8bc0103cd8578\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"62dba39508ceec10\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"e2b50749a7f6d9fa\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"98fb0e85f45f1346\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"9791d29645ecc8e7\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"c214e60b09bea3a8\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"5dcf1df41b56ab8c\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"6d4dd764b2a1d48b\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"398d14727c73ffdd\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"97e7ca6cdbf838b5\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"41b433747ba747f0\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"22bb78873ebc9f8c\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"e61a5200c248e8a5\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"4844c1ca64e3f61d\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"9abb430cec434481\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"7f51a4f477756cda\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"036a47b72f1273b8\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"4b4aa234516c64f0\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"a0202be2895b7d75\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"19af85529ae27cc2\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"6f3ba3541f523f94\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"6fdb887490b473d3\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"3dff16869f7dea73\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"16c96289ae0b4554\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"f9e90d563b6355dc\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"74ce8c154f97a002\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"eecfe68d53996a00\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a85b0eaf495389ab\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"5e0fcf782a27e6d0\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"6115f71f7ead68b8\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"11c69ce3293b17dd\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"9f32daac887cfcf2\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"daf9e7f528acfd36\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"b1a16dbb8df520ab\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"44ed14bb9fb83bc0\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"7423c8f71054c5b6\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"0286d2a41f888888\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"410ac734cee9de5e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"c12e89127f13d053\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"826d5c4f6aadaa5c\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"c141296fe16df331\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"8072c0bdcbb1a2e7\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"ae8a5690f0aaba8b\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"2e6346759d28471f\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"a375144cc53c08e1\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"d40c3a178aafed52\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"99ae31900c48bd27\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8a5f541c0f085287\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"4f363163ed05f3a2\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"78114ab7789037e0\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"2911421821a75248\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"897e0f6ca62c0b25\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"6cbf5c9f8efcf5fa\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"e95b4739275cf37e\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"8df36302030386fd\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"ef1821d31baf0654\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"5d30ea2452d2e0ba\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"114d5342be68f627\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"171f94246ef837e4\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"bd160325450a6b7d\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"75373cda79b9adb1\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"c977caef4353e829\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"99690f44fcdc350f\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"d25ae57b3cc7154f\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"bbe875d16ff8de6f\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"2716f5c2d4eab8c6\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"0b7dce9c1216faec\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"1fb08cd3d6ce5b91\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"bc16b7795f84655d\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"880b281010d93b9b\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"b548df05a39410b8\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"362c444114a52c78\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"0e7c3f90d0be1cf9\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"e88a801a3769340f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"8ce7e29f42eb51a4\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7097881c0ff02b55\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"c5d06b496a8d1aba\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"1fc10c1384afb27b\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"68896bd767076c16\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"04087a5d606bf738\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"bbbe0727dcb30364\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"c08f3d6f4faf1fee\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"fb6c841de2bf0158\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"7dce82298235805b\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"545fbc92078d5af8\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"5489399f33649ccd\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"ad80772ea015c915\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"8816ce774494451d\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"a006ea4420f68c87\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e28a5eb666009c57\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"3e1e4c4937412069\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"46523c64d0e7f0bc\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"fc3172d12c1e94d7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"97c61eb190d52901\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"183a689cc5117c20\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"fd51235611f25822\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"27cad05e815dc7af\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"46955ebf4a94e68a\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"8a7b1f9bea7fae5f\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"905ef989b77b0b51\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"3b44c20e6e13a956\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"63de1171502dfe84\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"d986e0cf50424ed6\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"700f6201907531dc\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6dc128a4fe4469ae\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"a230674abe446318\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"efd61982d9caf66e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"bbd8d8d7374257d3\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"a41105aeeb164f83\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"3a3c7b1ee8ca33ca\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"51928f32e8bbcb93\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"845021497ec1070b\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"a02728260eb6e7bd\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"c366f7784cc9768e\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"3721fc8dd5dff1bd\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"d18efed8bd9394b1\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"41e36b4f317190c2\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"00fc4887e64b5854\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"867a237fab453b33\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"3d9ca48f59236fd4\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"4141d497e16fa9db\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"09b5cccdff677058\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"ea4a1fa49923133c\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"2c178dde342e2848\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"0a3476119efa08a9\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"bc9b6fca07e4e113\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"27975db70164c42d\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"acd8f7f9305d6804\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b5296c6d0c900c62\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"a36c64033b852ee5\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"bfcb8d6223bf85b9\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0d74acadd28bb1bc\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"ae9d55a049f958fd\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"6cebe3b0dc709093\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"9d9aad6223329feb\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"9238dc9701cb5d0a\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"03045bdaf1cc9eef\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"155220489906b791\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"54296510be5f50ec\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"56db953ba47bc26a\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"d700a44fa3ef351b\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"46a6dab3e9c83c3e\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"9d31da396455462e\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"5c877d656a416bd3\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"80eafab8c42f7e6d\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"0f9ef94665014eef\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"c708cb7d4543fe7a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"bcccfde9020b38be\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"9c91fd3d218fc2ac\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"19825671124dc222\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"a1c382eedcf7a38a\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"1909cce36d30e017\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"5cc0d90bf0718bcb\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"307461dfcf9d4c5e\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"b331f96d3294d174\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"a9a84a64717559b7\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"0b81f62c255843bf\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"86761b4e284c36f6\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"913979ff71b41da6\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"3c6d8769690a0422\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"6e72848a83a6006f\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"9af57017f2a1f72a\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"e98959ba735e6e5a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"82414c2cf324a897\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"6a5b62eb85087894\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"c40ae35e7397a447\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"dbbed46f84846afb\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"678fb4d99af63ef7\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"297aa5f30e445fdd\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"e5453a47f8eb0fa3\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"348502aa64d61140\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"34dd56cd782ce0b8\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"3bcc9e981b47ad94\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"a1e9bc0b8cf57075\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"fce43ca879ec602a\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"a56f8894574e748e\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"26317832e04cd8e1\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"562cd32cdb9e8692\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"449e280405b5fc79\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"e91fbe9387659a64\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"440f80e61f2697d0\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"fe476d91ca6e9b44\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"32a2b82f534ec758\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"8e93c674fdddf6ce\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"ef18cf0a466f4f92\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"24e2d8a61081e14c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"290285c15e1c8421\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"3a2fe3272b629b48\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"4bfddc567df048a1\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"447914866876d5f8\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"3f1031ec45cd729c\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"00feafe837f46588\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"d13c3ab55bc6cac7\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"7c893a4a41f639be\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"b0422206a833b278\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"e8b63c4cc3bf69ff\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"d7d7210f6186f478\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"637aa4b8eed5b657\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"bf552bd441c7ae17\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"09621bf89cdab4b0\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"736c0a64a3f4d334\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"98f4b1c7688ed007\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"6eae3da311fef80d\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"f7de7ebbc6aba34a\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"c5a3b322081b63e6\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"b3fb0128c1ab20c1\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"54a19ba103a56314\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"128366252cfe2d9a\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"c2374a1a71be3370\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"62934e321e2dbc31\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"2b52d1a485e0233b\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"68d570544ba17a27\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"9140fc48d69b4f05\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"69e52cdc40df2c85\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"80beb0c7aee83ae2\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"b509baad6cd3e4e3\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"007e74ccfdc62cdd\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"d6f9233c50dfd994\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"e831a3bc8925780e\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"d301b570ae7d7c70\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"19196c3575f5da89\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"0f9acf2c404274b6\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"af5059ad0d75f710\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"14f759d9aa4d95f1\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"e6e2b52301c210e2\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"cbfafba43e533074\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"cc0784c1c88dacbf\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"35392f9906e75cd3\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"275c0c0c5cdaea5d\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"c70c6b185bc5f952\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"ff329f46799083ab\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"c300945803cc771b\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"3ca00207b22df363\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"3567a0695de70395\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"354a608c43d9d87b\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"7fbecd2177c6131f\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"f7c2e2721d1b0b83\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"2cace0a340721bdd\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"f3d86ecafd8f8495\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"06657610271a535d\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"f07f9c7cd8f8bbcc\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"2ce3393dec888b8a\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"7f48bdccdcdb47eb\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a4adbb8c4cf43305\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"0e04a3bf95866591\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"690ed1042473fe28\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"bacce27adc1ee069\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"7f1ce6718133f063\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"740847d164d9a092\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"e958127d06079628\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"344fb73b975956bb\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"7a7f61e48b5a598d\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"0b0b873888cbf965\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"1928acb69b0fde31\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"4e8538bf562360d6\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"b63896547fccd7b7\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"d7d540fc7d4cae9f\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"480bf6ef8f6eea8f\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"163f2bacb91431f6\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"8d18f01b06827211\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"4703a307d493bbd3\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"3651f277385e36e5\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"a9f23fb05d3df57a\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"80053c8b83189b4d\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"2bfd6a5f672897a7\",\"/knowledge-medium/src/plugins/geo/index.js\":\"c407bc7742575094\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"079f20f9812106be\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"688756bc086e6b24\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"9cbe08e27c7d73d2\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"2dab4d5d9177ae5c\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"459f5c08649774a7\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"f34224f29e3da356\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"87990a59e3537769\",\"/knowledge-medium/src/plugins/geo/query.js\":\"afe3bcafdbd108fa\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"1b036ceb0ce34a35\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"dc68e67a9b3906fb\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"f291d337747477c7\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"e6789fc358f5ca03\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"70efb550ea82ba7d\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"98f7059bbd929ca4\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"b5fceb18574a276a\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"9d5911895c02ac10\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"debe61173353743b\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"f54e62507e498ea8\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"832407b11fe41c4f\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"2a21ee0829b3ba01\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"f7a1b14ccf221d56\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"2f2f6dbe38d5c854\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"425aa45746b00223\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"afd1e2bcd9b59b86\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"a3375fcc6c6e78fd\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"33987286c6a2eb94\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"7d31c4fba3530e93\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"d6449d497bb9c294\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"0c362041d055cdab\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"4ebc7e37005e263c\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"f97289e93b4080a3\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"aad1ad2f115bd188\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"9717c0a28def80e8\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"9f40ffd0c4d8c28e\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"ca0a30399f2bacf5\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"3cc1302a2fa2674f\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"ac073a13ce2dcc57\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"bf2d2e32cceb678a\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"76039750732e2df3\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"6f7d652dab5441c5\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"58f5172c5f38d848\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4930813c45f906f9\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"5a5749aaa161a1b5\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"b020c47b7dbe6c89\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"ebed6c94929d10ec\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"767e0fac045ecfcf\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"478c9897cb445ab9\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"fa3ded750de68f36\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"165774762d272595\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"74a6c1f77f1bc7a9\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d0aee0f0ff9f3490\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"2c81f3fe170d069e\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"c77d9925a7f13d89\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"532a830db872cc0f\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"031f11b762f9fd25\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"165d99659743c0a5\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"3cb8a5b396427c46\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"7b09f313c08a3643\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"0f067ceb34eb7c8b\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"67bf934d9f25fb58\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"14bd260fba70ba65\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"d26777228d31f64e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"fd566383efda34d5\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ad5036c7ebb2e7e1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"bfbc925fc3800d81\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"b2ace79a2852bfc1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"602b9dffe4295385\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"cfd121b351af788f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"4de3050899799222\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d54020103c160666\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"198a78f8475257b8\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"ff34c83c3c848678\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"4efd933ff0112232\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"885b6b8e006c9142\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"df8eb81f599d9903\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"7819286a0c87ba11\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"bb7e7ad7f5eaa53c\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"5a8868ce2b66fa99\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"b2101cf9856331e5\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"23bf895003f29ef2\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"cfd2fda42fb64d7e\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"a2bec43e60260d39\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"b042e7bfec5f7b99\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"d27e88c19952f78f\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"ea810b4db195138d\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"de8b49e16150a98a\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"849958b24aa31731\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"0e0a3e62d415ec52\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3c74b1fa396ccf23\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"0ac01a02e93d8ff7\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"0df684df9369cfa9\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"8fd55fe9ec1011e7\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"ade90a899745796f\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"6c0b46d978b35534\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"2a808f4a3e8f05c1\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"f3a4766c849139ec\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"ab0e0618408304f8\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"47252cbf6c8a270c\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"66bbceddeee71870\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"1c87022c1d0d38b8\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"4cf11e7f116ae24f\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"33c46308f3febefe\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"b465aeecf46c9833\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"a4b20082199d2741\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"2072e5d983d2b217\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"b5779e6e1fb5bb41\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"c2fa3c497ccfc378\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"a637e3e019c4f4d8\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"3943f804fe0afb0f\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"e24ecb30988fcc25\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"65a3fd79d949b8ce\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"370c688c4a538916\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"2617f0a37c0ffb9b\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"2401abcf7c43606e\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"af44a2d322278af8\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"738d5b2587f3af09\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"dbedc89ac7c00a71\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"d825b5b5f8f2a428\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"45ccec147c584a83\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"e852e87dd6940664\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"b1c95466aca6e5a8\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"480b1673d9ca8d29\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"94555ab5d36cedf5\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"8e2222d396c5b006\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"3aa5fede945e9b73\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"db812ddd358b8e54\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"8cb4c2a32dbed05b\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"82fe976718989f89\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"8c00052f36f14832\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"4d4d2c4451888521\",\"/knowledge-medium/src/plugins/recents/index.js\":\"ecab1b703010f5c5\",\"/knowledge-medium/src/plugins/recents/target.js\":\"1cb498a00253d4a6\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"39c5d20f8db9a9d2\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"f27f8d5d44aa31f7\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"c57e36567af7c7ee\",\"/knowledge-medium/src/plugins/references/index.js\":\"b20f32f7c4c6f103\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"58c94d0353d59653\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"e7c5397ea0b92ab9\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"38a036ad3d558dc5\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"43dd3adb3b47f120\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"84d2e259a71882e8\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"2ff8ba89cb07cd27\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"c3b2132796fad79f\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e1063ee186e07100\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"7f4bf8c2ce5e5361\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"99f7f584084dd948\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"aa9d42e663b0b637\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"1fc3dab720a7f793\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"ecf3bf1b1082435b\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"b11b529922018d63\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"e4933b3acab98750\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"e300a216006ca396\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"0d561d18c6bd09f0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"1b64d877bf558d0c\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"785cc71a17dfc979\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"2c45f4da37b1ea4c\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"4e6907b6d9e562d8\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"1e8f4a3e9ca670f3\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"a3a82bc91de67891\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"cb08f26ea6db2b59\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"a9ca69a1f9cbf57d\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"358ec10b94163995\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"d0bf743ae4223259\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"0e56c484ce53af51\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"80fa63e2dfc4db57\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"8aa5d423bcdc8b33\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"a3cc84e8fc24723f\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"c54498b5d64d7cf6\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"6d2c1f2e36881050\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"c7a67db7c677e9b6\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"2dd4d026a788db73\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"b150b0c990dbefcd\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"31209a320bea5a14\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"94c7317a88af2d4a\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"e73e95fb56428422\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"a2efdbf469ce5d5a\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"7b6e5ea591fb30a5\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"40ad15269ece00c7\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"0c39473b7b3a5500\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"bce89fd4dff5bd67\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"5d6eac21e66388c9\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"491c13871e19ecf6\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"5bc89db905012f2a\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"ebb96f4625525948\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"43e11c1f251618c0\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"ceb73a5fc8000707\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"9cb6d389106a1e22\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"489036e889ffc96b\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"b110ddb625bed51f\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"7279b1ddf60a8090\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"49ca503e8068b730\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"0d8a394b4908a888\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"1e747af046a352a0\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"3c954361bad2186b\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"327794c125722b6f\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"cb7c5d630c641147\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"f6f8e2519ae8805b\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"7c9018a8d1db97fd\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"ee1c70bac3ab4f95\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"9917e4ba46fd696a\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"55e265802403a4bf\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"c4735b0390bfe5fa\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"1eaeda702a42a0aa\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"98fbcfe185401cb6\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"12c6eadf471d5775\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2ae924ae3f8e92b0\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"516afe978211477e\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"09fc654f7444e7de\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"26038569cbddae2f\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"084e038036226b27\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"34ed20b707c7e4cb\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"895830a072adff18\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"6f0cb4b687fe7e49\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"d07401b952ca1e94\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"17f16c671be9a448\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"e74cc8b23ae998a8\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"a445c357a71077e1\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"bc8ce25e51880a5c\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"9ee308056d92be89\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"4b70259c11710395\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"a87466225ed33a00\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"b2cb309d0884409f\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"67e72fd4689f25a8\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"c990ba8df8171fcb\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"d347b834f63070a9\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"96627233cc7911ec\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"a2b71a20a4bed1c6\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"6a2d449d3a5d79a9\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"9b193896fa93436d\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"adbe93619e3b9814\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"28a88a3c3373961d\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"720db75338b0a0b2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a209a419350f00fd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"b6c00ce10e7164b5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"8a4d9f90af5cbd81\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"11e2ad660f020810\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"ea32ba915e3c3003\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"c9117b32ff10b5ca\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"85034d64b5f6ec2c\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"6162b8cc000415ac\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"61ddce7a5a675e67\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"13dcdbae048c4790\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"0f03cf4a2230f739\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"ea48beb24d3cbbab\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"394a035c1c9cb0fd\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"859ef2884680038c\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"efe2a645c6414296\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"0b801140f1f64a05\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"95f6041aa1110005\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"8268440389974694\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"6840cce5194a9cb8\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"7e4f3f8ebea7b047\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"5ded7c9dfdcb4a53\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"734fe6f79c31ecf4\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"6c533177ed04d7ba\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"7bda5ea0f943bd63\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"6e36e8ce03dfd1f4\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"cb32fc64b8352e60\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"d07abb0d5030e4a8\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"2b97568ab68a67ca\",\"/knowledge-medium/src/plugins/tables/index.js\":\"9e3c3df053ddd0ef\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"08a9882643673f69\",\"/knowledge-medium/src/plugins/tables/model.js\":\"f15ebe44548515af\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"5bbe82b36edadaae\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"25baa43e4e53a58d\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"4298d303e117829b\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"9e8d8c5fb76b7d05\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"8b76685b44dad0fc\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"9b062e7402ee434a\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"2287029db1810e9b\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"8bab03651ae2a840\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"1f121d0b259e2038\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"8e528a148e28484a\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"dc8596bc7aa58a70\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"9cb75c88c5e920a2\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"a356f9b5f8641c4b\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"f0b24cae1e910980\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"794919ccd60bc1f5\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"f221167ed1badf19\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"a5d32320097f376b\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"a9ae88af6d59f33f\",\"/knowledge-medium/src/plugins/todo/index.js\":\"98906a65a986e179\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"0bb9d09deccc0a10\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"896942b85624b343\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"f2bffd48969f4080\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"b274eb821a10a9bc\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"f92400ea2aec9a1d\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"5b8efbbce32b5b5a\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"decd2bdbb07b19a9\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"64bdd3134e2b663c\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"d777a951e89eeac3\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"f4ce7ff6454bcf03\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"5608e8950f66e3fa\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"9d259d8d3ee8002a\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"b720146a9303dd82\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"306069cfe4d33f83\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"758da5c71a12b9d7\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"d1279f4db71da376\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"5dc67c5c7b44437a\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"97469b4e533b0763\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"ce9d2e891d4aa96c\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"4b458ae8ed6bacaf\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"c2bf270f8269f27a\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"6938ade6723cf25e\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"14d0f1ebd91ad510\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"f5955e2ca11dae00\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"2834c82b4c6ca334\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"d700eac2480ca6ca\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"8e95dfb8d6f9cc67\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"cc30d21713ebf62a\",\"/knowledge-medium/src/registerServiceWorker.js\":\"6287e3d87a080a31\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"afd45b1771032237\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"8b64fa25eb602c05\",\"/knowledge-medium/src/services/authStorage.js\":\"f65aae72602ee61e\",\"/knowledge-medium/src/services/powersync.js\":\"9ed30fc32a73fd2a\",\"/knowledge-medium/src/services/supabase.js\":\"99c8f0228bb2ec11\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"1a560824e211cfab\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"fd83f0b73ccdfea9\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f2085f9ffd0727da\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"917fa828fc4f4466\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"e87952d8c0509be1\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"462a166163086a1c\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"31bf0fd587fd638d\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"4ea565f4e0a850ea\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"78e646e99fa26c02\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"1a5c32e74e60bfa8\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"239f86a7afdc2599\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"13a4fa35bdc4248f\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"08918d1d0baa6d5a\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"3644153aefacf2b6\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"f6f264b068553092\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"ec81d241ab3a7b15\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"9629916113296bac\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"08fa7d9c1fd54326\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"de9951827943f4d4\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"8b30ea27bfaf1245\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"33342c82e2063005\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"c6b628f8adba1232\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b2dc7790c932ef50\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"6e008a579047be56\",\"/knowledge-medium/src/shortcuts/types.js\":\"bae1f123577acdc0\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"6d00e0b6ad4af7a1\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"b1aca7ab708bb63e\",\"/knowledge-medium/src/shortcuts/utils.js\":\"c08bdbcf91c09419\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"2ed6dcd2a34c48cd\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"0ab386c99e2002ea\",\"/knowledge-medium/src/sync/byteTransform.js\":\"8051c99f55ea2e57\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"f2043f33e4a0c046\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"20dabeac6b46460e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"04ba6e6c251b69fe\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"01c0503c7712c72a\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"881827caab535cdd\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"e28587fb5769c7b2\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"a5a13c883b3aff72\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"5025c3325877f414\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"c48937aeeb30d7b0\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"9ccde8c87adfefff\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"c7586f1d6c1e6a4b\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"240526f052455ad6\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"de51d32944f9a1a5\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"a8ca38c9a81fac6f\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"b47ff3f9a4204a3e\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"b01ed07f44e772b0\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"05c4b2332eb7b2f7\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"5736228f67abb694\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"7d2a86b7ba20f6f9\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"ffcbdd6ecbc573b7\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"837b2f45905a504e\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"37e84b2340c18e9b\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"ee30f17702aa4da8\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"6924a103e0ac7bbd\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"d284e711f7c24d49\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"a2851ea606417c39\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"3c73ab152eca8ebb\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"660781728d57f036\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"1c2db6dda4fb7afa\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"4eb951204bfbb4e5\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"757d3e8f402cc173\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"2dfd6b56654c8fa2\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"9d1fe0e28d7a86da\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"56c3eacd56f6c059\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"d176b998d097db04\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"cfee125f6c3fd157\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b2635728ba3fc902\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"b93b381ea130f73f\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"1b7b87397bae4a2f\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"8c39383cf1b17ac5\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"00206769f3cc259a\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"65fd71fa391da699\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"82ab4691e4a38e1e\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"e75d44decce71f0c\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"592f5043bc1cc7c8\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"1e5d87e38a520db9\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"8de6898fb3470df4\",\"/knowledge-medium/src/sync/transform.js\":\"e37141fcbfa173de\",\"/knowledge-medium/src/themeBootDefaults.js\":\"363475ce6e434643\",\"/knowledge-medium/src/types.js\":\"6a52664759fe321f\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"e214eb52a54646c3\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"d52d7e29ea3aa43a\",\"/knowledge-medium/src/utils/array.js\":\"40223c20781e11a5\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"5b2ed527a336ad31\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"7ebef194e24bc231\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"fbd9a9f49de3eb0d\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"7b973faeae13e58a\",\"/knowledge-medium/src/utils/callbackSet.js\":\"3ccdd57bfb0cfe3f\",\"/knowledge-medium/src/utils/clientId.js\":\"60e5a5ba8978c8f0\",\"/knowledge-medium/src/utils/codemirror.js\":\"6849f709aa965830\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"44d5617155a90451\",\"/knowledge-medium/src/utils/copy.js\":\"a0a60a74f06303b1\",\"/knowledge-medium/src/utils/dailyPage.js\":\"d2c80bd859c84a9e\",\"/knowledge-medium/src/utils/dbForensics.js\":\"8078a944c79a58c4\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"4ea5aaabf5dc43af\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"cf2f856c1278f00b\",\"/knowledge-medium/src/utils/dialogs.js\":\"b274bc88f03ac1be\",\"/knowledge-medium/src/utils/dom.js\":\"21d4e4f74dbce1ad\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"28395b92ffcab149\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"4951fd6b84fac820\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"774d0eb1174912c5\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"ab45e882db26bf24\",\"/knowledge-medium/src/utils/flipSlide.js\":\"b0efd53530199d27\",\"/knowledge-medium/src/utils/fnv1a.js\":\"f9550e5b0dd45382\",\"/knowledge-medium/src/utils/formatBytes.js\":\"96d278378383f74b\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"6039d2f6a465484b\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"9bcbcdee993869fa\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"7f73c5ca48b17273\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"f7d0b10df83ab9fa\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"15ab638c94cf9b8f\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e97976551f659463\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"c79df5eb79d15fda\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"107acc1cc35427de\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"d295f2a2cc730a8a\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"344dec62b39ffb89\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"87bd88c47a7dea4f\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"5e6bef370f175969\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"ebcbb058e3117948\",\"/knowledge-medium/src/utils/markdownParser.js\":\"ad9308c4839eab3b\",\"/knowledge-medium/src/utils/memoize.js\":\"27b9d16c4c452ead\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"ec604e77a2e79281\",\"/knowledge-medium/src/utils/nameList.js\":\"0f96ec597dd52551\",\"/knowledge-medium/src/utils/navigation.js\":\"d9467e805c952f7b\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"b751c11b74277bb5\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"eb6010abecd38d00\",\"/knowledge-medium/src/utils/panelClearance.js\":\"785acc9c5612371b\",\"/knowledge-medium/src/utils/panelHistory.js\":\"884f2a753446a983\",\"/knowledge-medium/src/utils/panelLanes.js\":\"a8b968089fc36237\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"433595e6f5dabac1\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f08800baa266db71\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"4b20d36fc83f1408\",\"/knowledge-medium/src/utils/platform.js\":\"53358848c810f798\",\"/knowledge-medium/src/utils/pluralize.js\":\"7f8256d149017ccc\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"42eda24eff3596e7\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"591af5426db8dd35\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"679aad4bb13e027a\",\"/knowledge-medium/src/utils/react.js\":\"45699ce2c251e021\",\"/knowledge-medium/src/utils/relativeDate.js\":\"392d64f178d01633\",\"/knowledge-medium/src/utils/relativeTime.js\":\"257d59736e268092\",\"/knowledge-medium/src/utils/renderScope.js\":\"7dcf9c520a41c8cd\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"688c894cb97b35a6\",\"/knowledge-medium/src/utils/routing.js\":\"4c39446c5021b36c\",\"/knowledge-medium/src/utils/safeMode.js\":\"33df4bf694b1dadf\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"f59042d9c1b40719\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"bf662940519e37c0\",\"/knowledge-medium/src/utils/selection.js\":\"def765907b63e4bf\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"a2b2b3bec5d5410f\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"6f81817dab88bf16\",\"/knowledge-medium/src/utils/state.js\":\"4b0500acdf4e1807\",\"/knowledge-medium/src/utils/string.js\":\"4d5b228bdab282e2\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"46bc242f9ce9dc44\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"b426dc6a60c90dee\",\"/knowledge-medium/src/utils/toast.js\":\"9910ea31a3819da9\",\"/knowledge-medium/src/utils/toggleStore.js\":\"ec1341b4bf5f5742\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"daa217a917a701dd\",\"/knowledge-medium/src/utils/userActivity.js\":\"77541019a1beb71f\",\"/knowledge-medium/src/utils/viewTransition.js\":\"9c0618e041701486\",\"/knowledge-medium/src/utils/viewport.js\":\"5fa46f6df3d883e7\",\"/knowledge-medium/src/utils/webLock.js\":\"f18b26154df3cfc2\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"b11f7b893e25b63a\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"bef6802279e5489f\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"9ef1e8210e914725\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"cce28a5485231bbf\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"eb10cf0453e1316c\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"e1da9f175aeebe99\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"37d4d6d8835e178e\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"95e69a92f8a4f9db\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"a1c0d697c3bd207e\",\"/knowledge-medium/src/vendor/react-dom.js\":\"1b2f121fa77db961\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"ea0e310f0669631f\",\"/knowledge-medium/src/vendor/react.js\":\"99b544ac3eb0ff7e\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

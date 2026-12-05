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
		buildId: "b00d0b24f9f8-b85eda1f",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"4ac86592c8410c99\",\"/knowledge-medium/index.html\":\"4ac86592c8410c99\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"aecd838431901431\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DRb9QxYw.js\":\"d76b9081addaf8ee\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"4307abb8ec363a4a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS--QJhgFvR.js\":\"47887dc919103b80\",\"/knowledge-medium/chunks/FacadeVFS-CDAr0DLs.js\":\"c8bf7dc484df94a6\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Beo1QP9O.js\":\"b801344725c49a8b\",\"/knowledge-medium/chunks/MemoryVFS-CCLr0nmo.js\":\"424e750f4e2ece17\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-B64KWEI_.js\":\"c2a41d626d24eba8\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-C7J6DIu9.js\":\"fb86a17f0afdb024\",\"/knowledge-medium/chunks/Preview-DLCw7ZZY.js\":\"1adda5cd74d7a889\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-CXn0u-kU.js\":\"3b67525869806bce\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-Ba8-cHYC.js\":\"40aabb76f3e8513d\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-Bo7FIACG.js\":\"9f418cf12448f551\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-mnzTVsZt.js\":\"4d29074868320126\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-8J_jF6Q_.js\":\"cdb18a39f5478c30\",\"/knowledge-medium/chunks/react-BDR-0k4f.js\":\"cef52db08d8d65d2\",\"/knowledge-medium/chunks/react-BQHfbUzy.js\":\"deb444f6605a0105\",\"/knowledge-medium/chunks/react-BgN_Jvum.js\":\"2d57a56e3ced82b7\",\"/knowledge-medium/chunks/react-Cd4QbyOU.js\":\"5bae3fcaedbbb035\",\"/knowledge-medium/chunks/react-D538qKd4.js\":\"542ac422b88cab5c\",\"/knowledge-medium/chunks/react-DG9kICtR.js\":\"d3500c4b2f44c2f6\",\"/knowledge-medium/chunks/react-DLIJM0nL.js\":\"0902d4f6bc96726b\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BYJhQOMN.js\":\"a920646862ce2622\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Ds1ceZlK.js\":\"a681dec6a9449deb\",\"/knowledge-medium/chunks/react-dom-server.edge.production-83dR0Zwu.js\":\"f62033bf5f148909\",\"/knowledge-medium/chunks/server.browser-C9AxZDEk.js\":\"3b213503ddf3da41\",\"/knowledge-medium/chunks/textarea-CadhFVDt.js\":\"20cf7d61b14f5239\",\"/knowledge-medium/chunks/ui-BZqHkEEn.js\":\"4b8f358d5fe5c3a5\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"be3ad3b7890ad79c\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"09cb58a81f74c358\",\"/knowledge-medium/src/appUpdate.js\":\"b3f5933537e78713\",\"/knowledge-medium/src/appVersion.js\":\"389ff2ab6d0524bb\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"10a41b59ceaa22d0\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"4d42fd65957dc604\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"810145199f1cf7dd\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"195f0a7ec8f4aa06\",\"/knowledge-medium/src/components/BlockComponent.js\":\"83b1b868167e3947\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"49307fd6a5c419ae\",\"/knowledge-medium/src/components/BlockEditor.js\":\"42a5fbbdfc5346df\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"2c08916e40bd4109\",\"/knowledge-medium/src/components/BlockProperties.js\":\"121da4c7999188c3\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"19012cee01322686\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"0c11d7bdd0027c89\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"51e9781d20d4ede1\",\"/knowledge-medium/src/components/DividerHandle.js\":\"89d38dec0da2a447\",\"/knowledge-medium/src/components/DraftEditor.js\":\"86e5d7178d7f89c3\",\"/knowledge-medium/src/components/GutterPill.js\":\"395acf8a78f8488d\",\"/knowledge-medium/src/components/Header.js\":\"a46cd6f9364e8e6e\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"cf9b733999796ea4\",\"/knowledge-medium/src/components/Login.js\":\"2f3eeee9cba2729b\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"1b5cee7f2deb8d9e\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"ad252789de2c4f06\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"245800f5e25bbb8e\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"ce0ebf479c303af7\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"80938d3122f88818\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"d020fa0487e3f7c5\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"eb43f1fb4ad15d2d\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"3072c9679fcbc55d\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"c14dcfe2197a0407\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"1b128ae0b72a13c5\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"ce4409979f2d7c4f\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"1bd6d4d891e2fa52\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"c6987cc4fe7072c3\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"27ef83f84cdb7c0b\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"8aa68bcea6aa05fa\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"d9b78d93c4d12fcc\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"a53fb2c44a6e1362\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"fc06ca426e9256f4\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"790226c67d470d96\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"fc54e5f52d3deb1f\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"696ca801b7b03d37\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"a8ef4ff8a9e4cddd\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"47872bd42683c7eb\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"aacfa741dce541b8\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"c994f54e4204bff8\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"e24bd0f735a9724b\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"c613b311d110bc9e\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"d20408020ad3cb18\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"4863ef1d4ea98538\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"71adf5d9fa96765d\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"469655c655d53848\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"9b3598d7b3a4d93b\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"2258be0635a806a7\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"7d7a9c11031bd471\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"cb6ad2130a993400\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"530164377ae94ecd\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"e63444191f8b43c4\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"8e852190fe54a612\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"b73451428488f4c1\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"a3685395a57e68fb\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"a433322c8ea8d7d0\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d6c600ff0ab734aa\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"04329fec87728ebe\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b636e3efdc8fde29\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"f8d9f7e0c22dd9c8\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"6d9a99ae312f20a1\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"59c51cb91388d59d\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"92937d29d80ead10\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"bc7f71f4e9000cc8\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e7f2e21bb8f85d4e\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"bf5b29434f72143b\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"9778df85822d60ce\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"62f5d04a818d2043\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"2ea2e57bcb9d603a\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"dbf4ed3abf66d8b2\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"4afe56908e409bdf\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"9a3bd29e53b99ded\",\"/knowledge-medium/src/components/ui/button.js\":\"52885e48893e22ce\",\"/knowledge-medium/src/components/ui/card.js\":\"adaf3aa09b9fc52a\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"d927c77d6c2dcd6e\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"3fc4b2af80013786\",\"/knowledge-medium/src/components/ui/command.js\":\"9f903b9b7a47f82d\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"ff0b4593d1055933\",\"/knowledge-medium/src/components/ui/dialog.js\":\"5a092c922596d153\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"170949e61ed933bf\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"3e48e15f1a23e685\",\"/knowledge-medium/src/components/ui/index.js\":\"b7ac181b72c1fa40\",\"/knowledge-medium/src/components/ui/input.js\":\"715a272efd83f5b3\",\"/knowledge-medium/src/components/ui/kbd.js\":\"4bde4461b52e5389\",\"/knowledge-medium/src/components/ui/label.js\":\"3ea1340b60c475e6\",\"/knowledge-medium/src/components/ui/textarea.js\":\"af1f63a4150a9190\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"ddf73ca0594ab006\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"38f2071da08edfb3\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"ea263a157f38e7cc\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"007b726e93306d23\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"f877d7a664338e7d\",\"/knowledge-medium/src/components/util/error.js\":\"bbd9086ac681efdc\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"a28ea5b2055ba2a0\",\"/knowledge-medium/src/components/util/suspense.js\":\"27c43f67813ebd68\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"96b3c11a082faf68\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"f6c697c17f3b2553\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"41d8777f9114297a\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"d802574b8d7779fc\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"9b07191de4a2b352\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"ee7970bb03b3fbe1\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"9c0fa060fff737c5\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"2ec177e7ebf82707\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"c9bcb16f1762f325\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"ff2d8e3862b6da6f\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"590a835e776ea922\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"2d13c0c1cce929fc\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"026a9a010742fbc4\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"b6bd806cabbcc477\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"0b12efe2d4aa9e56\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"eef03ad3d0e93944\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"c0156f155fa4b7ce\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"f0331b89706ac1f8\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"1f0302395f7987f8\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"77f452af87f02aa3\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"6f4a39a756ca9d9b\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"573e7234f6e697fb\",\"/knowledge-medium/src/context/block.js\":\"7ef10da1ed9e40ca\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"25576d67961eaf68\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"94013f9837292d8c\",\"/knowledge-medium/src/context/repo.js\":\"1bafd92cc6a88f72\",\"/knowledge-medium/src/data/aliasClaim.js\":\"93c1dede5bcce7f9\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ce2e084d7c97b789\",\"/knowledge-medium/src/data/api/blockData.js\":\"87760dcf71a14053\",\"/knowledge-medium/src/data/api/blockType.js\":\"ce37ce67891036a4\",\"/knowledge-medium/src/data/api/changeScope.js\":\"f75b7b9087cde057\",\"/knowledge-medium/src/data/api/codecs.js\":\"f2ba1d6958b83049\",\"/knowledge-medium/src/data/api/derivedData.js\":\"d05d36f0d6bb9b34\",\"/knowledge-medium/src/data/api/errors.js\":\"c7368f60e8ecdb2c\",\"/knowledge-medium/src/data/api/events.js\":\"fe485656f09385cd\",\"/knowledge-medium/src/data/api/handle.js\":\"2a38736518393b9d\",\"/knowledge-medium/src/data/api/index.js\":\"388a45383e05f777\",\"/knowledge-medium/src/data/api/mutator.js\":\"c7db4ea68ac4ce68\",\"/knowledge-medium/src/data/api/processor.js\":\"0ecd835c471486b7\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"459c80b12f6cd346\",\"/knowledge-medium/src/data/api/query.js\":\"6e9ba9432c29afe6\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"938dea94dcc5f035\",\"/knowledge-medium/src/data/api/schema.js\":\"2a38736518393b9d\",\"/knowledge-medium/src/data/api/tx.js\":\"2a38736518393b9d\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"13bbca6272e1d28c\",\"/knowledge-medium/src/data/api/user.js\":\"6a5c47833d2c9799\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"e6c19b543affb0c9\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"216c1645b9e60685\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"5342f8c3ed4b4145\",\"/knowledge-medium/src/data/block.js\":\"f1a30c670f88ceb2\",\"/knowledge-medium/src/data/blockCache.js\":\"1d361b328d2bd684\",\"/knowledge-medium/src/data/blockId.js\":\"e615782e6149cc3d\",\"/knowledge-medium/src/data/blockLiveness.js\":\"e94cec334d9f9468\",\"/knowledge-medium/src/data/blockMerge.js\":\"c006b00a0ced7a87\",\"/knowledge-medium/src/data/blockSchema.js\":\"879791239c97e8e5\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"a96c9d001abc5595\",\"/knowledge-medium/src/data/blockTypes.js\":\"da7bc363a97ee90d\",\"/knowledge-medium/src/data/childrenView.js\":\"7b8daaa84695f21e\",\"/knowledge-medium/src/data/clientContext.js\":\"d6a0cbda3109023c\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d4e8ab27ec9b05c7\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"6732346e86d2009e\",\"/knowledge-medium/src/data/derivedIds.js\":\"0568ee4339935bf3\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"72bbc99625dcbb50\",\"/knowledge-medium/src/data/facetBridge.js\":\"fd19d5fa5960571e\",\"/knowledge-medium/src/data/facets.js\":\"3e8375a468b8d974\",\"/knowledge-medium/src/data/globalState.js\":\"cb57518de59ff49b\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"75a21d0f9fbf5d64\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"a76d5f429d5a99ce\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"8b32a015bfcdc016\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"e9b86dfb5f29227a\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"475e6d0a4b34e5f7\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"508a76c3412bd218\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"f5c1da57a6c5fb37\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"9671af979944c85e\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"ae1736071cbee63c\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"f0465c0a6710f835\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"2de7d0f07c0370d8\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"1508be15b6911dcf\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"2b7ef0e1ece06f0c\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"19f9623bac42cb78\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"b44972ded6402df0\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"4becaf747b5f537a\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"3abcd823f6228679\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"8d1ead5280e3a468\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"8f1b3723aa30a1f1\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"ce58c87d189e0a7e\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"1decc31f3122557b\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"3df15007630a6aca\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"0ce4e50854a140b2\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"a42388dffafad829\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"7f1a8fdcc0e56b02\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"802fcab271306536\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"cf007f1e4676c3f5\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"cf856c5566510c3d\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"d27fb9e14c54475c\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"ea0a7484e0c4ae12\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"65b7943528afa7a7\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"9c37a924710a068b\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"33d78b46d50f23ef\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"6acc8dfd02cadc0c\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"145209a2a248e5df\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"794bca96ab44f475\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"d105088988e3b150\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"c882215efb3b48d8\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"75533edf8c94608c\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"25802060e954a4fa\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"3bcb83f10cf2ca3b\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4cdb1357b39c6092\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"cc307ac939f1ef92\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"5bf5a3f4c2b93b80\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"c3f6bda9b1c8eae5\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"dbb0828ecf6c26a0\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"be6157b8fe4637f8\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"3afb88a443614294\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"8f5ebea393fffbc7\",\"/knowledge-medium/src/data/invalidation.js\":\"c4d6e312fa2a1b36\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"561f791904bfea4e\",\"/knowledge-medium/src/data/kernelPage.js\":\"279826c1199155dd\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"303bd6a1a5c36341\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"44f45312cd4203ad\",\"/knowledge-medium/src/data/localDbStorage.js\":\"a2edbf591029910e\",\"/knowledge-medium/src/data/localDbVfs.js\":\"da63630d1771c608\",\"/knowledge-medium/src/data/localSchema.js\":\"38d30fdd1a7ad8a9\",\"/knowledge-medium/src/data/maintenance.js\":\"135c3051ed69d843\",\"/knowledge-medium/src/data/mergeProperties.js\":\"bcd04b201fc309d5\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"ed55ba59de7a5e9f\",\"/knowledge-medium/src/data/migrationsPage.js\":\"d422ccec461adc59\",\"/knowledge-medium/src/data/mutators.js\":\"0e7c1354a834d62c\",\"/knowledge-medium/src/data/orderKey.js\":\"b9e58a3fa427ef3f\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"73f0e25bc82940f3\",\"/knowledge-medium/src/data/outlineSurface.js\":\"e13322b2ad7b6f45\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"ae9685d248f65424\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"32f1fe90a454eecb\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"131e886511f5ed6b\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"5b3270f5bfa57951\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"584c2f602538124e\",\"/knowledge-medium/src/data/properties.js\":\"3c8a547148aa22dd\",\"/knowledge-medium/src/data/propertiesPage.js\":\"559de59994f62403\",\"/knowledge-medium/src/data/propertyChildren.js\":\"e0af3b9cb9e33167\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"4a6db0da507a715d\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"3dc7fcbf8e45030c\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"7bd6386030a3a03c\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"c96c23d50364cc47\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"6c43280242775d4b\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"f59f5897376d1fa6\",\"/knowledge-medium/src/data/propertySeeds.js\":\"53770f7a8c5377f6\",\"/knowledge-medium/src/data/recentsPage.js\":\"420e21e35878c500\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c3c799af259ad2ca\",\"/knowledge-medium/src/data/referenceBlock.js\":\"dc26051cb93f91ae\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"97ef7667d336098b\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"edf5e25e276262fa\",\"/knowledge-medium/src/data/repo.js\":\"49770a166055efa0\",\"/knowledge-medium/src/data/repoProvider.js\":\"493536203cfd9a4f\",\"/knowledge-medium/src/data/rowProperty.js\":\"f4e98ac976f17914\",\"/knowledge-medium/src/data/searchFilter.js\":\"be0f9bba68b30cca\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"32d5ab76a496b23b\",\"/knowledge-medium/src/data/stateBlocks.js\":\"5721a7aaac969d6c\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"fb4708ee049a4793\",\"/knowledge-medium/src/data/structuralInsert.js\":\"9ed21a74860816fe\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"30a6c78fe34ad2bd\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"ccc44e8984837076\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"a74e7011a98749dd\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"7b7cc062b8c07ab5\",\"/knowledge-medium/src/data/targets.js\":\"ad6129cf69ca0a38\",\"/knowledge-medium/src/data/typeColors.js\":\"87d9f58311fea770\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"99efd90dd648a72e\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"03317d70906cff58\",\"/knowledge-medium/src/data/typeExtraction.js\":\"37e3c482c15c3102\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"843dca58de49b748\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"798ccde4f82b36a0\",\"/knowledge-medium/src/data/typeSeeds.js\":\"c84686ac5e34f02a\",\"/knowledge-medium/src/data/typeTagger.js\":\"3da5fd5da9ad06a9\",\"/knowledge-medium/src/data/typedRecords.js\":\"21a56703024f3c60\",\"/knowledge-medium/src/data/typesPage.js\":\"4861fd8bb475fe61\",\"/knowledge-medium/src/data/userPrefs.js\":\"a0e970051545f0c7\",\"/knowledge-medium/src/data/userSchemasService.js\":\"762f976ece750e34\",\"/knowledge-medium/src/data/userTypesService.js\":\"8664df0791cf7478\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"129323bbf1de7173\",\"/knowledge-medium/src/data/visibleChildren.js\":\"219a29fe0255893b\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"c974afacaabd4ef5\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"509e4ae7f8020826\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"c89b42f51c68b8af\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"ea76e4629fc52b8e\",\"/knowledge-medium/src/data/workspaces.js\":\"b1f0df2138caabf1\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"12b076bedcba5ae1\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"22815b34fa1b6dca\",\"/knowledge-medium/src/editor/atTrigger.js\":\"01365480a2731500\",\"/knowledge-medium/src/editor/autocomplete.js\":\"1ecbafab2158bf60\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"07862950829c3a36\",\"/knowledge-medium/src/editor/contentFlush.js\":\"b1a7cb6d87a70123\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"848b0ef59c8b1ef1\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"91196b88303000e1\",\"/knowledge-medium/src/editor/insertImage.js\":\"3a794d45d60e7df4\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"13fd482d02c8da9c\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"7d9b4d2e7a32b116\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"bc523c4e9a1faff0\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"b537874cf48f1f53\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"78806c0f8f31898c\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"267334a2eb213da7\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"d4b7d5cf2229ef65\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"1b030a16449fd25e\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"a9dd01842850e295\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"4939aebb1d60a633\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"00c1c9d437d73409\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"f4236e4740fa923c\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"339f00603ed746d7\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"0b99ff239d98f5df\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"fe94b298f5359ced\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"e36775b932fa610f\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"9ff6d94f469cfa82\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"6e53036051789204\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"b9dbbd0c27a9a492\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"902203ae9643913b\",\"/knowledge-medium/src/extensions/core.js\":\"a32964c77f030d01\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"533ff093f8a2ab0c\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"44d4cbb6147930af\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"d37f705756c108ee\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"4874048f448bc013\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"ce334ce0bfa13d1f\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"9bbb7371bbb86862\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"51b6efa0ff11e910\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"2e69112fd4cd1db5\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"e599219fc66a256d\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"d1a1faa5db815e4c\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"c07872e0748fdf9c\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"f9ca98a4ac9e9eff\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"7311f9505018bd31\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"564d1265165a099e\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"de98b5c3e796ddf7\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"31339ddf87515d50\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"449e35fdfe6921f3\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"8b6b51ade8abfff6\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"b1a394173e1e8cc2\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"80a5c8b80651261c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"6e64c539ffad27e8\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"351d5aefcd99ba9d\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"cb86292c51a4973f\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"54f4e3cfea369ee2\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"e4d5614cb8f98256\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"9be5361f30cb41e5\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"d8f63f1e0bd38b27\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"5d4affee8adc9b14\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"353a7339062f691d\",\"/knowledge-medium/src/facets/facet.js\":\"bb6e967afb4ac312\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"85425cd518706a1d\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"ffd3c2bb5518cc41\",\"/knowledge-medium/src/facets/togglable.js\":\"6db33df55b6d6e28\",\"/knowledge-medium/src/facets/variantFacet.js\":\"d674cf8c11616884\",\"/knowledge-medium/src/facets/verbFacet.js\":\"42155d22a2caadd2\",\"/knowledge-medium/src/hooks/block.js\":\"4ffaa7704d1f8f8e\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"c33f6b49b41ba07b\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"831c27dfb2db4edc\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"e2da1e5a1b208a02\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"2bd9cd011f9b13e5\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"653575efd91ff628\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"510e5de4ae242325\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"e733f81d5947d59b\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"bdabadea829a4d0a\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"1ec849f3888477ac\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"dc9827a0843804e6\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"3270b927cf52c0de\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"5e63f81e02d0862d\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"4201b5a673fb825c\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"3ff5759d65770b72\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"fc8c6bf51b84be86\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"b3a6e50b80dce727\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"28250a80fb10e1f3\",\"/knowledge-medium/src/lib/utils.js\":\"54649cbf3c46ebdf\",\"/knowledge-medium/src/main.js\":\"fbd638aa34ba9c51\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"a15fa38dd01463f5\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"aff047f06291c87f\",\"/knowledge-medium/src/markdown/context.js\":\"b812daa3f69dfd79\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"7126bf74aa66609a\",\"/knowledge-medium/src/markdown/extensions.js\":\"aa51b989fc629a43\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"eadc66423d55e302\",\"/knowledge-medium/src/minimal-editor.js\":\"6b3781b7684fa04a\",\"/knowledge-medium/src/paste/armedCut.js\":\"2067d27acca017b6\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"049959f480cf0d15\",\"/knowledge-medium/src/paste/clipboard.js\":\"fc3857696c365e39\",\"/knowledge-medium/src/paste/decision.js\":\"023acaea1929ee67\",\"/knowledge-medium/src/paste/operations.js\":\"b5d425b722a908cb\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"5a6610b9ed9a4766\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"2464314c3541a523\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"08f90c2198c0645a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"0bab684d209a8a1d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"573c6252f55d7baa\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"a1b1f581e30af003\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"f1d85153cce23655\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"28b8a509ecfeb906\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"4f8bd9aa77fc5419\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"afe452f6e0e87cad\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"8d416b21f30662bf\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"b5aaa8438d6cb521\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"0c549d48d68794b6\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a81f389c923965fb\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"cb50b2548ca09005\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"8480607633ccdb47\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a664567b3fdd4e66\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"d25f40fc77989d16\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"64b331c4458dbfbc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"f04008c1a450345a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"66272c5ed00fe67f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"987b57c5f370122a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"3a1636874348962a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"998bd5cb943035e1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"59f8c9c0d7491fb8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"66b497c458f98f96\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"afcbc0bc836a23b0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"44732d35482d19ef\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"71cc6418cfd8c759\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"a4212722f5ba71c7\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"9d5a80044ee77941\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"dc999ba1574fba3b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"4e2642414d5f2baa\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"ccdc046aa1ba50df\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"8aba2c16119855b5\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"d1a1ca9ebe8d5af5\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"604161ea8c6aa59b\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"0bc05bfd9a41ebee\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"e601db76baa6c646\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"f8819d6065eeb559\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"03074d36511aba87\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"0f0ec88eb2df3f0e\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"00146c0d1d4ba2c2\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"e62046ff1b713b19\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"8650bb822820f58b\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"2a71b70deba35df9\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"b93c2f1f9bef9b3f\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"8eaed3e352d34abd\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"d7d02ed556d04e30\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"8031f2b616772940\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"f69ac72cb37d8b98\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"196e06ff46617855\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"6e42ddd3068fa10f\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"e970ab3c0acd4057\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"68677fe24491e017\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"0bce7bba2fb1784c\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"0111ffcce2990589\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"a55f7b7d73fd0b43\",\"/knowledge-medium/src/plugins/alias/index.js\":\"08252f3bd0ca350d\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"785620ac08b4e97c\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"d9e10d3ccf91ec28\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"fac3092b9431eaf3\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"431c3b68d166f488\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"647e925fbcdc2647\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"bbd97a5c8656ac43\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"7b72bb75e7bfa987\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"bd084b7828e2defa\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"4fc03667899a8cba\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"34afb1eebf24fcc2\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"84ee001663843f43\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"3b51e2b8e223e71e\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"5c4343e05724132e\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"d71463bb3971df4d\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"6dac909a5c964c15\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"a4564fb9ee3364a5\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"1d0ec7ff1b913eb2\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"62005216ccc76658\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"a33eed21c602e2c4\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"f57a7d75a724c5ac\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"78a1ee3e00b10be3\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"3d78682e2d2b8d60\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"479a6202f1cdd671\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"fc190fa2309d7bf0\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"4cc36baee41bf5be\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"a4c50d3a477c8f53\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"9fe4019d75b6e19e\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"5b3855e29c521b55\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"fa84329cbf1348e2\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"35585c0c92de77d4\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"cbb640655a8360ae\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"861ba3658a38e803\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"2ac1729f98fd0eab\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"ba326e873e98ee1b\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"0472ab07c4b73820\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"d7a5e8b9d3aafcca\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"9ba7c9003ce30a62\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"97d2620b66d48dd6\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"2cf09b896d181f1d\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a219438e98829d81\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"bbdb748f5472ffe3\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"be72c6663e46305a\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"55c11d85c5884372\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"310b9ac4fcbfa796\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"7d0f128aa4da84e4\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"ac2ce0b9f7e16728\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"5ef1f9d8384e43ac\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"6bfdeb799e5ba13c\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"8b057dc970e1402e\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"70a27934ebd06d5b\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"62b819b5fa29b388\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"53584a86703fcc15\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"73c9a4bc067f3a78\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"7dfc1b3b351e010c\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"4fcfc6eef83fd2b7\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"202316edad452355\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"f3aeddf908610466\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"2701d8544d5d14af\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"158a792a1e7d6100\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"893141f44fb8a950\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"2892c17ffd5b9bb4\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"9b40ba26a6cc2c3b\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"24edb0b5e51cf0fc\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"a4404de69d5c8627\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"b229fa1e507b5187\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"ab08efc03a8e8228\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"d52fee462d35f8d3\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"c9ddc7e6d5bb1685\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"535bdb46afc650e0\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"ab696153f50258b1\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"67f3fb8fe7a183dc\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"433f56a567c12024\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"e0bc706e61f4eff3\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"8aa196c7e7c54934\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"1fd07ba6315354e4\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"21f3688a8ce1ddae\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"1916124ce09543a9\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"23ab07f6ab214fb9\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"da2df314f5fba099\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"e5fc301675130e6c\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"455f9ba8d747d943\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"075b2fab370e5982\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"b584847031df7ab6\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"5ab3946649f92e90\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"e5ab4cd6efcd3a42\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"e9f2aa0e492543ef\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"8b6c8c8c0c81ab86\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6fc50db16b2be34e\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"eed9d3c450f7c3a0\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"75b0a603fe50d7cb\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"c9b3da14b0e4952a\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"0b02e186bfa46bd6\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"93d6f20c903a3eac\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"47124c27a39fba43\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"76ec6cdb4ba22de1\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"bd84f81e9a9ccbe5\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"820d220a686af54e\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"4f964f6b23606337\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"edba6c12587f584d\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"316476102a0f4d01\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"f9c82bec8ceec86e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"525c0f2dfcac2f06\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"f6647b8ca2ca8a5d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"3c77ead93bc5daf8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"7252c9b806ebce4c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"0f838c3d52db07ae\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"095f5db7a7ea1e2b\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"fe0450c72db7087c\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"67fb0f58d17b3d50\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5bd846a97f265e01\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"c562f27e3f4b23ad\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"9fb35f3f004790e1\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"7b61b2c8ee464b23\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"a8837b09617e1215\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"1564ef2f23028cd9\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"16fe07a008810e7c\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"8d0c3bef0692cba7\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"2534c988d75ae791\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"8641fa036f9c4980\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"8459fdd700410b62\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"af0b99b1499704bb\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"cbf125ee6a2cba1a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"f74fc4ab0a48079e\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"36085e3b6d2f60a7\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"8da694348258231f\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"0b33e8997b02c994\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"8ad8c496d48325ef\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"436e4bcf371a523a\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"90bd2b4fa697785c\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"b52dcadebca4be9e\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"666a43bd892a3fb1\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"4e1e824166a8b5b4\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"035a92c9bb6466fb\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"29f08450d5cbaa13\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"60afc8734ca5f5a4\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"1fe0f4d2b3dcb990\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"d196152581657525\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"624de418c84f7b55\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b25bfb2051764944\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"f7d1b575492fcf32\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"dc167f82cd37d26d\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"970985b6ed08b28e\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"478524d897088f7f\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"696c6c51248e65ef\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"50be9890b0c1b1de\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"558f53ae3e9fe555\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"76337d6cf0b10c9e\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"105b24d57ee40eac\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"ed396df3ae96bddf\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"a736fb8ff38fe6d2\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"01c2cdb66000057c\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"f177991220dc63f2\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"e4cef886707ecb4c\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"8b8acb49c8b63043\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"e46ead18d2d6a801\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"0d30ac015355263e\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"f0263a507f659363\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"c3b99d5c84520e94\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"ca5ee50f5029b117\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"4fc5ff93cb4a2c5b\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"c2e96bda3381e075\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"c62a9e27301ffedd\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"721786e1b6175f7b\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"0818e8f3e7522c62\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"9f43f26c98c13f47\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"453d036ba45fd8e9\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"744c6eba2e61b759\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"1f8c2b4828c915b4\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"86c12744a469988e\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"44903027eaa1a948\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"4878ec4f99cc1fc1\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"03755308a29c72fe\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"1985bc328bf78c81\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"40452fc70450d228\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"b3487aeb3cfae671\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"07226bae50bf10a2\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"d5c7f19b36af7801\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"2b62816ed431867e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"d349d0335d3d251a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"2805f06f62524312\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"843fc89824f946ca\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"7762b1cde721d4fd\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"69418a5675cff9df\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"e673e69562cdcbb3\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"f4e1be106645c12c\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"9501222eacd3ab1e\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0370feaf8981fda6\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"f58526060d545bad\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"b27494c04293c129\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"52c0cb710112be74\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"35c8dc6c989e5fe8\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"76eed06a14f79711\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"14cf85c87a8f4e05\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"20242918c090cb53\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"23fb9607d6c79861\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"a4829eb0bd357b5a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"e6dbd3270c083a54\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"3a7771452328b106\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"c9be0d1d627b5314\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"c53447a1588b4c4b\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"106973a035fa2e51\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"99a23af5cd834a47\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"58ea294baad33de6\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"b22db95447278108\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"1555a31e616b48fb\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"f3c4f21d44dcd3fd\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"aa0ed593a8d0a10b\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"cfeb439fbeb9e010\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"51d970c601c3a490\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"485c49e58097f651\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"16a086c6393a9ec3\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"efc44be3cc5337a2\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"bbe4a118711aae9e\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"db364f641a9c4e16\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"459dbc90ecb2ab6d\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"d3c3f92ed554df5f\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"e2c68f638b10d285\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"076ee1f7bb566596\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"bdbfc9e496ec6b83\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"7152d47917641921\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"fdf83c367cdc7746\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"a4d93cc36a8d4219\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"b2228a994f47d7be\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"ae4b4331cf3716f0\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"8b82b22f0f04f5c5\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"0cbfa099915a92c0\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"fbcd8e86c46df71f\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"b6ad64b65bf1613e\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"2bc680e4e6c664ea\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"7724788d1a4042a5\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"9503ffd8c2bdb5fd\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"b2fde0d149602753\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"4fd3c4495165f270\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"85c4873e7ed648ab\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"6de535952e3048bd\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"602d748445109e4e\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"2563e06bd1f1ac4e\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"68a6b7bb2616d3c1\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"a73e82a227d5a577\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"f0b51d4f26899b86\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f82409ff7071f75e\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"af08ee199ac98859\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"7fea921ba1b21d76\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"a3935c0f6b227f7b\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"24863177052c0783\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"95843910c69ea2bc\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"bfa90e127b8d07db\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"2442b5fa1ea92ad8\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"9e544855f7b6fdb4\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"fd9e094102a66455\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"1e443c54955eed2b\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"42a0db8eb1264d9d\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"01017a9070a73c45\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"97cbbee32bc643a8\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"cc88ee2ba7f3cc42\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"2bff4022d24f38e0\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"58adc7412e51451e\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"85cdb539416a40f6\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a262d47e429660ec\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"5007661b9ce81671\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"00a7778732d8332c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"50e40882a0c9d536\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"f9398666c2ad242f\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"53e86e6bbd89ce0a\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"731350b9804c9e8a\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"d656123bece4230c\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"5f4d68b4dfb5c4fa\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"39071ae76327e951\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"502227561de6553f\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"54d95104a4141308\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"ffd3c8026992e88d\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"22928645f1a32dd8\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"d583a613f344e55f\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"fc78ed61dda8336e\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"bd905ab62fbf56c9\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"27bee2fe355db3e6\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"b84b98a5e058beae\",\"/knowledge-medium/src/plugins/geo/index.js\":\"cd4d6926c0913ffd\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"407fcf4510affe96\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"11e877d3dac985bb\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"af3cc24ba7ba7422\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"3efce2f29341e886\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"8b4392c43be58695\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"1ef37c36930bdd25\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"d7fab5c9c0b7733e\",\"/knowledge-medium/src/plugins/geo/query.js\":\"722204d2f14620ed\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"9692c425474f1d8a\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"6bf3d5b358024fb5\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"55570ad5d3144143\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"a61dbc7778ddefc4\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"3ba5aa265ea066c3\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"67dca8cc7a02a3b6\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"5046234d10510a37\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"79ff24dc70009895\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"b8815a4b81531077\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d078cd65beaaacc1\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"0d47e13a9e86f945\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"53578a0964d54ef0\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"180f992bf1dc628c\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"f5b22b78ff3456b2\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"54b07353a9c4d963\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"eb6b8ed0361fde8c\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"c403ef95fce67d94\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"1a9cb1ae8d0cb7f8\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"ef935b8f85a28d51\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"e15fbf500fa6e88f\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"2fcb05da2587fe0a\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"954c52dcdab6b440\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"8b7b1d60ac34fabe\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"10895e7df9e0e707\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"1f609f04fce7d67f\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"3947ad58cc80ba16\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"9a314b2c057191ad\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"08a00ad71aca080e\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"1a329e4234fc1cf3\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"8f4d456b951725e0\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"812a899cbff08ec2\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"e8c2e55f0bb7e32e\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"74877060ddb64390\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"a4683d4094bf0f13\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"b1b7d3604379025f\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"7f4800a1a5408bcc\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"188920763f038f3b\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"1a71af4099119e49\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"6c7cc5c406805b51\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"076545c06fe362c8\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"09a10571baa18b59\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"d5b6a13d0905c0cb\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"96d177865aa9fd0e\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"46330a49337b9c3b\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"704c7f4dbec35840\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"9e99ab3528b18690\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"144e7c96daf7eba6\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"ef7a97d8b24efb48\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"50205611a64200fe\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"6ed85ee889ede2f8\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"131bfa1d1298f875\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"953f86ed7af27271\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"a270d79d1e5d66b6\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"5eec0790b9e85cd3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"3ec5fe4eb15f3977\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8f37785a8d89e601\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"e8e8527c47b31a3a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"e38e19d54d707879\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"4cdf5559c199740e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f719db7dea574066\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"f003ecedeb7a5d33\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a97550ed4ee66079\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"63536237558ad553\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"a69c723b9ec5c01d\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"123886381ea381f2\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"b96a03321a69fd19\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"67f6ae4df3e42c24\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"7d25e4abcd1ab194\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"87b487eed622c0a3\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"ec31c21d388a3403\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"517578967363fcb4\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"cd3433eb88373e7f\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"1d88bb0a251240e4\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"f4df9df647808928\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"48bb255218617207\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"8274ab0ac56286d5\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"8538e35f52558ae2\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"bc0ea2bc6a60135b\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"d32ece3a7ceb9cd3\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"d3851ba516b6facc\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"56865eb1af6796ba\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"fa27c2f825c869fe\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"d7afc0e0b84df2ba\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b99912e352bd9c55\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"f467b48d2d205c85\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c37540d7e2adf3aa\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"8dac5bf15a23a4f5\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"1b8e287dcf1f4b10\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"eb5c5cf443c93972\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"c0362175296ac819\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"bb8f593b02aa2233\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"a52adc6d435fdae0\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"2e2696285497d837\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"81702645136996e2\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"200d227ea0ff82e6\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"a6c08cec0bd25764\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"2337fb537b005a3b\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"7268a3374ecfbb53\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"385081ddfee3a236\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"2f9855e69fd8d8d3\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9d1d67d66395eb07\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"6c8d6b241995524e\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"da3a66285487541c\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"a0d322c240797671\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"35c30b8342e2fa91\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"3dd087702b1d6711\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"250c82110614a0b5\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"c023e3d158248b9e\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"cd3a980fe5d3d41f\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"dfef70c6a6755540\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"be44968b846d5948\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"51e6c3797adb5714\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"d21a4b7267bb95f1\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"0292cff7d2bbbe39\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"562be25d37ea54fd\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"50bada25de1a249b\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"4ccf67294cbfa812\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"4cd9ebac2962d988\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"c5feeecdfb852ab9\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"29cee762baf09b07\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"3841ca4c72ff40e7\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"55b2e448215d0bf4\",\"/knowledge-medium/src/plugins/recents/index.js\":\"55eddb47e2237bf0\",\"/knowledge-medium/src/plugins/recents/target.js\":\"c392502fe62e9c66\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"2596ea220ffcfec3\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"d6be133a8bf273b3\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"8ca449a13ce22868\",\"/knowledge-medium/src/plugins/references/index.js\":\"c27e7a1c6ceccf49\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"4889fd5854f7eb2e\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"e41574ce83112448\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"d9445eadd850bd66\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"cc774d267a419907\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"14cde2eab5d151c3\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"6372cd619bcb3c5a\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"377371f24c52335f\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"f5af45a763429f7a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c4bc8c3446174343\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"ae4902b73fafb283\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"749c7afdbd81db49\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"1cc1748b5b4cad15\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"158d3a347dbecf19\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"846f1cfaa231f7ad\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"d2d91b9e95be1d13\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"66dd0e2e3195aa84\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"15eb21fc50df5a2c\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"3a4150950982b0aa\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"072dab8a5b4ca7ca\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"7303f87143b9f3c6\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"011615ba405fb141\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"9f5375bfacbe530c\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"ea5b0977b97b2e76\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"9e761364b40f84dd\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"e6ec8ce83b8fe042\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"34bf356cc12b962c\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"9a4f82c38637ea92\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"256b3d585c30cced\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"6e8e53c46e0ddebe\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"850261629dbdc2a0\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"b1f82f60ddd60866\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"b3b3a2a3ca6eaed7\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"506945e1a7f07182\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"7de80bbd139541e6\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"b738b19f4b3aa236\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"ac59513c6774989f\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"f0eab1a9e8d64fee\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"cd39e94802a1e1b9\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"42d3151e775ae8d3\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"df2ebdfd6f1db57d\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"2fa51f87f75ca4f6\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"a307feb5bdee9dbe\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"51e9adbdc218e598\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"b9ec7995f04cae3e\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"c163770972f1a783\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"b3d7d441f51c9aea\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"24bfd9d9f75612a1\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"454c267c0e356827\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"d68171e1baa5477f\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"f5e5f7725c58e81b\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"6f3faf07869fbde3\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0395ea52065423ec\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"d13710ffe220cb4d\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"6655eb451d34fffc\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"1bba8992e78d5ba6\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"c79ad285929ada06\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"1444148a0e0e2f12\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"b78fd7112b49efb1\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"5d7bd83bccf989fe\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"d0fdb07c700391ee\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"5be68f7e43f690c9\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"58bb89bcd487c2ab\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"d6c77ea821ef1dc1\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"10143f98485f2509\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"b68f1edb45f88170\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"1786e5fbd10c7f96\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"1dbd08bc828ef42a\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"720bb438be365a4a\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"ef593f68c6ecd0af\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b228f9fff92fbaf5\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"cfd5aa4cb1e922da\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"fe24a1cab7aa5f43\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"e44a8128d9f57447\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4cd8f55f4b7148a7\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"c495b1176cae1aaf\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"46d4ad0591b3d68f\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"e0e2313502aeb439\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"05da85ca043dcd25\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"0b04c206cd926313\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"476cb789129cf67b\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"a250099bc9c17b28\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"2a7a3e1b26f44727\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"84a92a76242790ba\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"b33a9ddb4d06e3d7\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"52d5521ae9e5363c\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"bce72fe1c4708b14\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"7e13b1a369f1fc05\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"71f8531c5360de7e\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"5648a7c487daf171\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"063e863f45efcdca\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"7b39b39751f5814e\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"24b8d460b6d4a2d7\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"de7b4d60eb3dc00f\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"ba56947680368fff\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"31e95be1efaa949f\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"04dd8d0e8520ac11\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"9cae67b12b0c28ff\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"f1ccf41f0458338e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"00f5e5616dc58ba8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"683662c0fcb13742\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"7573e13377c21f91\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"ce2c590fc6d86f9b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"977157871953838a\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"bad2a35b4cc3e80b\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"f45b6ce443248d53\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"d5e572ceddf98110\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"9c28d5b67f5fd264\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"233b4342aec3ca27\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"e4f617a21b4776d6\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"dd853c8ab20483a7\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"3b580b67f51acc3a\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"ab70dfabcd13c9cf\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"1718b75cea389c99\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"a8b7b2321eb05a20\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"37aef6d2abe24243\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"1e4e3cf2755d1324\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"36d361ccb306ce7b\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"82ed1b1ae19fa2e1\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"f8a426aa3f7dbc37\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"b46d87b9775e68a3\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"c95e0dd502bb0d8a\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"d6ee0095fb03b0d1\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"b542b00911f390c5\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"301718af401c631b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"7ee944e2b67c502a\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"b6a7f22a8158e5d0\",\"/knowledge-medium/src/plugins/tables/model.js\":\"b562f485a7b6170b\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"532b8cd8d373fa27\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"26554093778fc19c\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"298d578c23efc155\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"9747ffc0253de16c\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"580da921ebdfea9c\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"bcf6d928d0b39bdc\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"73c1c23010874de0\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"a0f99570d95f2b46\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"fc689ed4a65d8a1e\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"c0820af9158e0dff\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"fb50ef0212b4d374\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"53c3e7572aeb10e6\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"3084ad2a8cc232da\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"aa76eb68717f7ccb\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"e55d5a39a84225b0\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"0cc3643d19e105fe\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"301d70f2a1f687ff\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"e67e17716480fb8a\",\"/knowledge-medium/src/plugins/todo/index.js\":\"681e5964b173305d\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"dc22f30380f9eddd\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"676aeaa40957c397\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"9702f7396ba0f35e\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"5dbce1c8842c7bab\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"c09df853554f5602\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"f2e6800b46c3a10f\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"d8d240ae54cb1feb\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"7698e2030d6c86b7\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"bb63edac386e583d\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"0c6ac501e74a9652\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"608237005b45e613\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"de8f009c1c951714\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"70a0c660439d545a\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"f317873f30924b02\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"b069aa64036e7d42\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"450a7aba1410bb25\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"2332fe8e9b1a8731\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"59d9bc9de547864d\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"70eb7205a7934deb\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"fbfb12bd20c23381\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"f3642b1552020b82\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"7adacad6cddd75ef\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"a5b694fe1d221272\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"bbe1469ccd7cba9f\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"593177a9f13782e7\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"717814dea2129f45\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"216082da2522f640\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"4e0f269cce500791\",\"/knowledge-medium/src/registerServiceWorker.js\":\"833cd51f1667379e\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"570f123db1f52db2\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"0e95cb039bd723dd\",\"/knowledge-medium/src/services/authStorage.js\":\"089be326b02f85cc\",\"/knowledge-medium/src/services/powersync.js\":\"00665eff6d0bcc41\",\"/knowledge-medium/src/services/supabase.js\":\"10f9813e726eaa76\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"f6fc10345c30fbe5\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"b283ca41840dc47c\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"4de663b2204837df\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"d0d25781baf61984\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"485aede40cae0f1b\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"e4431c70ded473a1\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"7c3fb25971fcec6e\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"c14a158ddf24273a\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"ac7bbc735d75826d\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"8f37edcb0efa1925\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"24fb0578b8a7674c\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"413eb0e01dd5ed35\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"f62965f309769858\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"75336ef0de1017dd\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"4255ac29e91ea1c6\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"4f59b57f351a8792\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"e07e1969b782872f\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"f6c38ade0e2d1fed\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"0d94c1c418b8121d\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"df02e2a7fa0f6c7f\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"dec216d8aab44f25\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"d7d61b257536774c\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"727e040883245997\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"5099ff6ee4c1be5a\",\"/knowledge-medium/src/shortcuts/types.js\":\"87f38276d06431d9\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"039f30a8011abf0a\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"6efce72c919aa6f6\",\"/knowledge-medium/src/shortcuts/utils.js\":\"4d71b0efaa360324\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"c5354fa97b673785\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"c21ff22f60197768\",\"/knowledge-medium/src/sync/byteTransform.js\":\"69dd9ae8dfc7c3ae\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"4b7d6cc780e9434a\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"2852f98058f8a6fb\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"7a7c6e3ff733b526\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"429e24d5db55da74\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"ef226cd7d62618df\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"12baae6953e77e44\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"94d79943a4df1ca6\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"b62dab52650d4756\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"ecbdf1209f3f4d53\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"6a87e4c87a4557dc\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"e1feff4e680634c3\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"7ec5465e2476a10e\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"957beea73a17b685\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"8a370fd8b4340e18\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"6d8023b229253473\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"845d93b526375325\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"ac315ac474b1f575\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"c06864b3fa061059\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"3a5986df1b19c467\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"b4f1b1cbe0cbf2ac\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"e31b6a68c0416ffb\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"a8c04da713240022\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"d057bd88967bcc30\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"c879066db354e871\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"5f846f4fafd8c56e\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"3d5398ebe67d42a4\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"7a794dd335995a4b\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"677303212428f833\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"9698d38c2a3c4143\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"afdbbc7e06f61526\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"57d8ae4edc909cfe\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"0567bc5cc15f0b5b\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"48bf19e4e98870f4\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"750d92beabb59f6c\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"89d8b003c17e8aa7\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"d57422a4d30000bb\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"fd11bfd38dc462a2\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"e6b5b0f5eb5abb1d\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"5a0b75bd50382ff2\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b92e91f78993b853\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"19c67f41420182cb\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"e062934908489d6b\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"ebd1d47128634091\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"5d98dbfe4ea74c64\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"a7cb9de0ec9bdb7a\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"08bfd66cb24f3c7f\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"e7157ef6d4f0251b\",\"/knowledge-medium/src/sync/transform.js\":\"5d663597aa4f16bb\",\"/knowledge-medium/src/themeBootDefaults.js\":\"5ece0f3174939111\",\"/knowledge-medium/src/types.js\":\"4e96f5de90ab42a9\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"5fc2c1a965e68592\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"3b244694b9673483\",\"/knowledge-medium/src/utils/array.js\":\"1a83e29accdd48d8\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"e14958d5f71df5d3\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"107792590deeaff5\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"79f5c455b3bb1db7\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"0df01d480b902340\",\"/knowledge-medium/src/utils/callbackSet.js\":\"7e45938daeab2b0d\",\"/knowledge-medium/src/utils/clientId.js\":\"ffc077f724f889b9\",\"/knowledge-medium/src/utils/codemirror.js\":\"f582a08460890021\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"3735ab9702ab0630\",\"/knowledge-medium/src/utils/copy.js\":\"939310bf5edfbda6\",\"/knowledge-medium/src/utils/dailyPage.js\":\"34ab544d96522689\",\"/knowledge-medium/src/utils/dbForensics.js\":\"83c51270464a06da\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"d677c90af1610f7b\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"901d0d71561b095f\",\"/knowledge-medium/src/utils/dialogs.js\":\"8def00d46c6bc0b1\",\"/knowledge-medium/src/utils/dom.js\":\"2d10a67acb9f96e9\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"07497345318128ad\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"ae2a583b13d8f0f9\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"f401e2e0c47f88ed\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"443dd8bd2a6588ab\",\"/knowledge-medium/src/utils/flipSlide.js\":\"c1b20a7ddeb90570\",\"/knowledge-medium/src/utils/fnv1a.js\":\"7b7c7c478e4c1303\",\"/knowledge-medium/src/utils/formatBytes.js\":\"4edf7c02e458198d\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"3982cefcb7a7fc26\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"4a87702993ccfc52\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"65ac926643146ccd\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"b06a39089918dfe7\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"b3560b0efc10378e\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"0125a3342b94e327\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"128c8a79020134ff\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"bde490a8bbddf011\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"b2362b49c060d06e\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"34029fdb1b590fa0\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"d767fe91f104cc29\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"5ac4bda822e2c5ad\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"f3fd7896846704be\",\"/knowledge-medium/src/utils/markdownParser.js\":\"b5348c83b1c44dc7\",\"/knowledge-medium/src/utils/memoize.js\":\"4e6a7501fe66ef0c\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"f789c29328e342a1\",\"/knowledge-medium/src/utils/nameList.js\":\"4bfef99011b973de\",\"/knowledge-medium/src/utils/navigation.js\":\"af59ac50d649efbc\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"cd1cdbb4ac187d17\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"e47550710de026e8\",\"/knowledge-medium/src/utils/panelClearance.js\":\"95172ec1e051df43\",\"/knowledge-medium/src/utils/panelHistory.js\":\"67d176cfad0d5cb0\",\"/knowledge-medium/src/utils/panelLanes.js\":\"0f9a0a651ca0f2ac\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"d17f09947ec85f56\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"6e368d46259c5cd4\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"a353ecacd45f6b03\",\"/knowledge-medium/src/utils/platform.js\":\"7d7f027cd069cd9c\",\"/knowledge-medium/src/utils/pluralize.js\":\"4abeb894b38397ac\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"62c1c6905bc46ac0\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"f263356d1ee72a52\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"e4a2cfaa23e76fdd\",\"/knowledge-medium/src/utils/react.js\":\"bbfa834867e0de7b\",\"/knowledge-medium/src/utils/relativeDate.js\":\"910a53f92e9c3281\",\"/knowledge-medium/src/utils/relativeTime.js\":\"ed093631c54ed3e4\",\"/knowledge-medium/src/utils/renderScope.js\":\"7d0c4ba83ffa5ed1\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"37cac4b65fd02ac1\",\"/knowledge-medium/src/utils/routing.js\":\"b643c214d797d08f\",\"/knowledge-medium/src/utils/safeMode.js\":\"a1335b1ab4fe333f\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"d5fecc965c29281a\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"7405ed0704b1aad0\",\"/knowledge-medium/src/utils/selection.js\":\"875842df60100cce\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"edae87df0b563b54\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"1c43f9b8b3febba0\",\"/knowledge-medium/src/utils/state.js\":\"f77ce26cfc10fe41\",\"/knowledge-medium/src/utils/string.js\":\"2705ea4ed993265b\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"5cc560e60cee06b7\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"f2b7403641996f4f\",\"/knowledge-medium/src/utils/toast.js\":\"5a4f3b40f1b3728f\",\"/knowledge-medium/src/utils/toggleStore.js\":\"c68b91601837f064\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"cbd7db59b6117c47\",\"/knowledge-medium/src/utils/userActivity.js\":\"e96443f4239d3edc\",\"/knowledge-medium/src/utils/viewTransition.js\":\"48bb86eabaf5c004\",\"/knowledge-medium/src/utils/viewport.js\":\"fc6aec06977c7ced\",\"/knowledge-medium/src/utils/webLock.js\":\"cb4576ea82f7c10f\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"a60d44212d4be739\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"374006d37841c35b\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"b93ddf81961da442\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"480515bfd4135706\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"8ea810f4f5176812\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"c13eaee2d823064f\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b0adc18dbf4ca715\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"f631f5175eb3275e\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"a05a96c1b4082f3a\",\"/knowledge-medium/src/vendor/react-dom.js\":\"58781fc700ac4748\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"6d335106314cbdc9\",\"/knowledge-medium/src/vendor/react.js\":\"190a42ac220052d9\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

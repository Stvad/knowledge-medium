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
		buildId: "ae7d555079cc-f62ca817",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"b66039355ad327cc\",\"/knowledge-medium/index.html\":\"b66039355ad327cc\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-okXTTBYz.js\":\"95f461e0c5b2c6d6\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"a7138096412c82fa\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BbOaewwf.js\":\"639264745e131d66\",\"/knowledge-medium/chunks/FacadeVFS-BI3xCc5Z.js\":\"69fcbb3fb92b4f6e\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-9XkJXQOL.js\":\"accecf0f1e40a0f1\",\"/knowledge-medium/chunks/MemoryVFS-BdTzi8iE.js\":\"3226121dfc77e3db\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-C0qGl6Qy.js\":\"73f44460f21a1e16\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-hho6iqjw.js\":\"adb4e49c2d3fe2ef\",\"/knowledge-medium/chunks/Preview-Cw0ILdOL.js\":\"720de338d70f5bca\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B5yxVgvL.js\":\"988e5de8f1a9f212\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-CATxVYXa.js\":\"671d8ceb219630f3\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-CsWW6RGQ.js\":\"2ecba26e49b1fc27\",\"/knowledge-medium/chunks/freezeExtensionImports-CYOz7m-n.js\":\"afbcd489629cf627\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-0hSEvThL.js\":\"35759854631ca522\",\"/knowledge-medium/chunks/react-AOxJCr9L.js\":\"da401f0e7f49afcd\",\"/knowledge-medium/chunks/react-BOA0P5OX.js\":\"e01367d393907f13\",\"/knowledge-medium/chunks/react-BcvZE62B.js\":\"cd8dcd2621b031c7\",\"/knowledge-medium/chunks/react-BlHO9JvK.js\":\"b2a7e10a980e07ef\",\"/knowledge-medium/chunks/react-BuPa7tih.js\":\"132c2df44f8616f9\",\"/knowledge-medium/chunks/react-DWW_oBAT.js\":\"5231c928e887a866\",\"/knowledge-medium/chunks/react-LlS8ZUmN.js\":\"57c6b9e6162139d7\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BvrFL__r.js\":\"96f452cff1488c31\",\"/knowledge-medium/chunks/react-dom-server.browser.production-zCQ_CQWo.js\":\"0292b7ee64c2fde1\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DhUP2FJJ.js\":\"38c6624de9683015\",\"/knowledge-medium/chunks/server.browser-ChanY8zK.js\":\"de48d7e12087b64d\",\"/knowledge-medium/chunks/textarea-CrlqHb9r.js\":\"43fd56187fcd32e8\",\"/knowledge-medium/chunks/ui-C0tTyI2W.js\":\"890c2d0792427cb1\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"de207ad771e07131\",\"/knowledge-medium/src/appUpdate.js\":\"5defefeda702f063\",\"/knowledge-medium/src/appVersion.js\":\"119b0c6105bb8c9a\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"d31f7fea25e6509f\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"c5ca79d4dddcbc9c\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"c46fd6b4b51f30aa\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"90169e7cef667ad0\",\"/knowledge-medium/src/components/BlockComponent.js\":\"6bbe9ae386fe07d4\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"1efba422f810c48c\",\"/knowledge-medium/src/components/BlockEditor.js\":\"cc21e64a79070a7f\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"67086dd8518dd12d\",\"/knowledge-medium/src/components/BlockProperties.js\":\"8999e6678310a663\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"3b54b9f81d49563e\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"c6eec32d5a17ac4b\",\"/knowledge-medium/src/components/DividerHandle.js\":\"d0adf3b6364d78e8\",\"/knowledge-medium/src/components/DraftEditor.js\":\"08f945c2a8d8cbca\",\"/knowledge-medium/src/components/GutterPill.js\":\"3c71aabdc7d4e15d\",\"/knowledge-medium/src/components/Header.js\":\"630b97e07ff5e795\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"27ece9163330a61d\",\"/knowledge-medium/src/components/Login.js\":\"f62146522c10c134\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"3eda7e0ea6733e98\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"c1342325bbe84528\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"8317fa4840101438\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"3895a70f7df18288\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"81549c390283a087\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"0c77d55eef54399c\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"086eeaeae0c4c07f\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"728507014c950075\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"0fbce7186e64a84b\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"ef139bd2234fd169\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"5148824b7e91dcd6\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"2e3bc499b832614a\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"d56e145edfdff58d\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"d4bdfed51e11352e\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"304751f481002a4a\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"af4b585cfeff0bf0\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"e8ee00b6c2ee72cc\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"ac3c8ce048645976\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"94997058f5c452cc\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"efed70bdeb1fc184\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"dbad3f1f09c66281\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"97bfd72d7411c189\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"d5d072ad261e3f9f\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"9c3de360e81da4d3\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"ab1dcabc9e940ff3\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"8b12d964c7be90ab\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"d1bc833834b384ca\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"7d8299daddc26fbf\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"944ce74ce1926c3d\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"cfd0639383654de3\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"04a53825e685f325\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"cdbbe025c6d29d18\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"b0b445e4e28e5198\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"5ef113413d477f77\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"0f9912c0845f2886\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"3a71c88049e4ee41\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"ae28a8ffb54c6e58\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"503f85c31f30b034\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"fa51f0c02cd6401c\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"a66269e52f763066\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"a61ebbbd85ffa03e\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"1597319b31247cf3\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"1d524b4e5e102379\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"2ee98e7ac7bf4d0c\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"64ed4dba493ee017\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"cd80d2f7e4f8d902\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"07586cedf5dce212\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"849c6c2e176b42d2\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"88815742698c5252\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"eee1f87f3e880ce6\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"fc30b7dd50b49c01\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"b0ae6f80683eac74\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"96e29ed80ce07a51\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"492db937ed763e59\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"92718cdd4871a022\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"99b42cf4b523a9e1\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"09e20c4c70ffc53b\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"4d67b09abff07dfb\",\"/knowledge-medium/src/components/ui/button.js\":\"c888a9a6533fb9c6\",\"/knowledge-medium/src/components/ui/card.js\":\"c2cf4cd3ca179a26\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"8535b2fc140c3e01\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"fd4403c3b019df3a\",\"/knowledge-medium/src/components/ui/command.js\":\"18551e1b447a8d9f\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"e2d96c94d74d0fb6\",\"/knowledge-medium/src/components/ui/dialog.js\":\"f0f3ec25f0c0ab4b\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"55f4a7e31f7af9b3\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"18262a8592a1fae1\",\"/knowledge-medium/src/components/ui/index.js\":\"0085bf6aee788ac9\",\"/knowledge-medium/src/components/ui/input.js\":\"da52475359739234\",\"/knowledge-medium/src/components/ui/kbd.js\":\"7609d97675a0da0e\",\"/knowledge-medium/src/components/ui/label.js\":\"d5ebf3783ca9def7\",\"/knowledge-medium/src/components/ui/textarea.js\":\"668cd29c4192eb54\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"ba3f47c7f56d578a\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"2d19651b34c87e21\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"945d61a4a6d96330\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"54263a9a6d148b84\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"2c42c6834b1e328d\",\"/knowledge-medium/src/components/util/error.js\":\"3a54fb331163dc33\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"e1bb975a09d11d75\",\"/knowledge-medium/src/components/util/suspense.js\":\"88f01d6a576bcff9\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"89f023b714a37f66\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"da21770f2d088776\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"c575f00659a49ef0\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"703ad643e6fd60bc\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"521a251302a84617\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f306b91ce101607a\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"fa3ac782292da636\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"8cc8e534865a5104\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"1b41d78d92ca5197\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"3c9c26908307d4be\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"7a71378197432bfc\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"f4e47bbc1ec30100\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a2e92d5949920039\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"a7b2e0221e4ee8bc\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"bd8caabb4d81f27c\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"2ac0147e981ed714\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"7405f8b8ad2d869b\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"8bc7fd28aff20798\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"9bed92a7be3b29bf\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"1941d725f819e704\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"f7d59facb0cc1bf3\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"90200d4cdbb1acef\",\"/knowledge-medium/src/context/block.js\":\"089290c565e08ea8\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"1aed4d262ad84501\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"a33e368ea954d360\",\"/knowledge-medium/src/context/repo.js\":\"9169fd37c3780834\",\"/knowledge-medium/src/data/aliasClaim.js\":\"ef4442b5ebe91a74\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"53b260f211a34984\",\"/knowledge-medium/src/data/api/blockData.js\":\"1d1e8e1af2fca096\",\"/knowledge-medium/src/data/api/blockType.js\":\"1bfcd629ff434188\",\"/knowledge-medium/src/data/api/changeScope.js\":\"969f39264b325b77\",\"/knowledge-medium/src/data/api/codecs.js\":\"8661beb32643c2aa\",\"/knowledge-medium/src/data/api/derivedData.js\":\"3fe7bdcd27fa02ee\",\"/knowledge-medium/src/data/api/errors.js\":\"0615bcd18cec29e9\",\"/knowledge-medium/src/data/api/events.js\":\"7b11173ab798b7c5\",\"/knowledge-medium/src/data/api/handle.js\":\"9b422aa8e038617c\",\"/knowledge-medium/src/data/api/index.js\":\"1a0336f61ac708ed\",\"/knowledge-medium/src/data/api/mutator.js\":\"bb5e1599e174d8ed\",\"/knowledge-medium/src/data/api/processor.js\":\"5a713e96808a5da7\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"73b3f426fa7a56ce\",\"/knowledge-medium/src/data/api/query.js\":\"6bb9478b645ffd15\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"be644e6b4bf12879\",\"/knowledge-medium/src/data/api/schema.js\":\"9b422aa8e038617c\",\"/knowledge-medium/src/data/api/tx.js\":\"9b422aa8e038617c\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"19f393acc4a4d26c\",\"/knowledge-medium/src/data/api/user.js\":\"502296d0c1cd662b\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"372609bb34d6d709\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"14f48debd286be18\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"62f137a26e6af7d0\",\"/knowledge-medium/src/data/block.js\":\"a98b44d2d9348fc9\",\"/knowledge-medium/src/data/blockCache.js\":\"b1e6afe7617b442b\",\"/knowledge-medium/src/data/blockId.js\":\"749343433497530f\",\"/knowledge-medium/src/data/blockLiveness.js\":\"8787ba6d2b6c56a6\",\"/knowledge-medium/src/data/blockMerge.js\":\"6bb5ddc1ecfd2021\",\"/knowledge-medium/src/data/blockSchema.js\":\"6628d46e02ce7220\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0320f3f1a0a942b3\",\"/knowledge-medium/src/data/blockTypes.js\":\"82c34b405087ffe6\",\"/knowledge-medium/src/data/childrenView.js\":\"5985dbd73d19ec9d\",\"/knowledge-medium/src/data/clientContext.js\":\"057ba07e3e36fd6c\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"3f1f00e9d6a25309\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"1c92916f1a41513d\",\"/knowledge-medium/src/data/derivedIds.js\":\"dcfe9d37e7eab88b\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"1046730e5d5301dc\",\"/knowledge-medium/src/data/facetBridge.js\":\"c35d7e5c19dc7fc1\",\"/knowledge-medium/src/data/facets.js\":\"b43aff6082ad3c7f\",\"/knowledge-medium/src/data/globalState.js\":\"b6c946231147a8f5\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"d218b91b0b3d3d8f\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"8979abb5a93d43ec\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"3c0d440990ae70e0\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"14f5c49ec3e0b801\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"0fc6f52f800aca58\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"0659d8aa93aa4d84\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"da35b2d597b5bc60\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"901c8762c3abb57a\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"572d08c8a839b84f\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"e758db09caab0b36\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"6a1d2ea462a4bea6\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"9a1f7bc6b203421d\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"5546707bbb56f6b0\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"a6a3795c8a96c773\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"8e6ca2b4f6b96025\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"2d6eabef70a32448\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"aab333df462c9a88\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"1c41341d29305090\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"b03e74f397aedc05\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"f7a0ecffc5323507\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"977d40fe04684905\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"35951f6cfc78b0bc\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"bfd2dbda71fbc640\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"1b7510a65076d0af\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"07c80426ee290662\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"a7ff10f806ca5e94\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"001039c53d6ec21f\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"5ce4c822533c5d61\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"726b68fc1283589e\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"71808c0e6239da9f\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"a3239e4428979ac4\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"b1ab4daf2fae0232\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"5498b8593574ec1f\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"6acb5103cda732ff\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"87d756c911d750a9\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"610e28a894721edc\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1c646558b9089183\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"5c0f7e2c07ba3cab\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"1a8a79d93b2509ad\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"f77bae864d53b19a\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4885b2ddc2cfd035\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"4c23969f29c2afbb\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"3fb4c99501fc3721\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"aa866b10b4e21526\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"10d035e3222e4a63\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"f4e5184a7539536c\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"dfb68cc85df0d272\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"f7fc2d774597a94a\",\"/knowledge-medium/src/data/invalidation.js\":\"6a01e6c9ec2fd2d7\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"058281592bf35de2\",\"/knowledge-medium/src/data/kernelPage.js\":\"651ea2205f595328\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"7d53d235b0dab343\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"7d968989b2572d8b\",\"/knowledge-medium/src/data/localDbStorage.js\":\"1699ee1838f9639b\",\"/knowledge-medium/src/data/localDbVfs.js\":\"de3ee52bc86217f7\",\"/knowledge-medium/src/data/localSchema.js\":\"411f18eaeaec0524\",\"/knowledge-medium/src/data/maintenance.js\":\"409e5638c51a7ea2\",\"/knowledge-medium/src/data/mergeProperties.js\":\"284ae2859f00efee\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"8dbe44b34996a441\",\"/knowledge-medium/src/data/migrationsPage.js\":\"b45fee322bbcadb2\",\"/knowledge-medium/src/data/mutators.js\":\"0c826c1d186c813e\",\"/knowledge-medium/src/data/orderKey.js\":\"b052607f71cbacb6\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"935a455c03cade7b\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d1f0d060ae3d3fb7\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"73593a80ff2752b4\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"c0398075d0f99099\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"6e9ff179ba687eef\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"1d84716c7643947b\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"0e06fe3f37a67a41\",\"/knowledge-medium/src/data/properties.js\":\"1a7d03a2d1b60b36\",\"/knowledge-medium/src/data/propertiesPage.js\":\"28817cb2be3212f0\",\"/knowledge-medium/src/data/propertyChildren.js\":\"278c6284138b16ba\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"28ad876d5e4509eb\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"8f60aef0c0aa33d9\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"60360cb997842411\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"9f79aaee35d5c928\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"e76e3ebd3c3cc235\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"8a8f049c2006c359\",\"/knowledge-medium/src/data/propertySeeds.js\":\"542a11d392717dff\",\"/knowledge-medium/src/data/recentsPage.js\":\"798a7ca22bf035a3\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"47c115d9631730f6\",\"/knowledge-medium/src/data/referenceBlock.js\":\"f562930de9d497e3\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"18e5f722133d2789\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"f77a26086af5e831\",\"/knowledge-medium/src/data/repo.js\":\"30c9906b5ef033db\",\"/knowledge-medium/src/data/repoProvider.js\":\"e0a8621dadf309f1\",\"/knowledge-medium/src/data/rowProperty.js\":\"c1aec7397dcd533d\",\"/knowledge-medium/src/data/searchFilter.js\":\"85c3aa0ee4a0aa98\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"fc5719a8afbe2a72\",\"/knowledge-medium/src/data/stateBlocks.js\":\"6d42105657c70597\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"51868f597c2705ba\",\"/knowledge-medium/src/data/structuralInsert.js\":\"3c54dc06d2fce43c\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"bf5692e5a1c2d55f\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"92d17c74818b22fa\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"f0c050858ae492df\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"93496763ae1fc216\",\"/knowledge-medium/src/data/targets.js\":\"285db8a4182b056c\",\"/knowledge-medium/src/data/typeColors.js\":\"1e88f9c2a507258b\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"d495697c2b859f60\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"3d0a7e22ac3960ab\",\"/knowledge-medium/src/data/typeExtraction.js\":\"fc3b29bd9a7998d8\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"93fc1a7b7f2b1993\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"b28fe74927f0b26f\",\"/knowledge-medium/src/data/typeSeeds.js\":\"6dc12434230ee5f1\",\"/knowledge-medium/src/data/typeTagger.js\":\"f33fbc2bd1bbdfe2\",\"/knowledge-medium/src/data/typedRecords.js\":\"76830431c6fbc4c2\",\"/knowledge-medium/src/data/typesPage.js\":\"6c31ced772bc4def\",\"/knowledge-medium/src/data/userPrefs.js\":\"f9458233044c1928\",\"/knowledge-medium/src/data/userSchemasService.js\":\"c91d9829c56d18c0\",\"/knowledge-medium/src/data/userTypesService.js\":\"dc3de54533461b58\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"d713cbd5273a06cc\",\"/knowledge-medium/src/data/visibleChildren.js\":\"b3ad4fdb7873230a\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"469f566a43372459\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"ead7f05db6927e0d\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"248fe0e84095a2cd\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"2be4cff67533dfc7\",\"/knowledge-medium/src/data/workspaces.js\":\"43572f7c61de955f\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"337aaf626d6e05c1\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"f47d27b282645ee5\",\"/knowledge-medium/src/editor/atTrigger.js\":\"e2242526ffa4d85d\",\"/knowledge-medium/src/editor/autocomplete.js\":\"1473249a915338b4\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"b7f0392e9df00442\",\"/knowledge-medium/src/editor/contentFlush.js\":\"81366abd78c54586\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"94b1f81dd96f0fca\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"74c943ec0d4239f7\",\"/knowledge-medium/src/editor/insertImage.js\":\"09a22ecb8439e891\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"5390c2386dfe7287\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"8900d6df2ade0b77\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"d09957a4159841ec\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"825e7ab64b92ecd9\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"061b79480b4b7f48\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"3698c246fb6ec084\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"3fbb0751e1f0f9a1\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"427390d813baef1a\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"7322314d5f52daed\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"8a3fccc4faedda02\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"fffe8f46f01054f6\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"36333f5e563b28de\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"5cb056c35e615b36\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"04ed62a010f51e52\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"4e37f29f46acfa29\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"71415c641675cd40\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"fc058158e06b7cd0\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"3ba7c4ff219f80b4\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"2d4eff7070a51a9e\",\"/knowledge-medium/src/extensions/core.js\":\"d4e9d9759580904e\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"18fc95a6ed1ea7e6\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"c335e4b4414c5a3c\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"a078a9ea96b485d7\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"26a08ef6183199c1\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"f556ee972bfd946a\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"d9c2352eb3b91e9c\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"cae8f0b4066de7e6\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"82f1f57c4f2e4905\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"6f9faffdb852c618\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"1a0267d58eaf44f3\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"a4b2ee7c6bbc1c83\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"9f3de1ad83318848\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"29d84962abbbea68\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"3709618529a36d5e\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"bda8b58a6dfa0e06\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"05550a9ca1d0d9a3\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"f1bbe695d114ee02\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"980b50ec8f4100a3\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"5287c6942f20f363\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"665124e3dd63a2e8\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"b9f7ca7156cbbfcf\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"49b7dc5bc56f2c52\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"e73a677ae70a0771\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"f545a3c2599a323b\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"fee0021981fba40b\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"db5553302e561a99\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"8084d7316e7258d3\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"172414936ea0e8e6\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"525a8519474d541f\",\"/knowledge-medium/src/facets/facet.js\":\"02b7cd35b8e76ca0\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"9b87e9bbb974a63c\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"a1a2c096cbc1d32f\",\"/knowledge-medium/src/facets/togglable.js\":\"e0e4e9c55e6627e2\",\"/knowledge-medium/src/facets/variantFacet.js\":\"f9542e7bb0c418e4\",\"/knowledge-medium/src/facets/verbFacet.js\":\"c49f1bf78505a0c7\",\"/knowledge-medium/src/hooks/block.js\":\"ab3eae83d0e87d60\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"3a5f3bccd6ce9a3d\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"0ae23cf02ff0f079\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"e834901299d23d39\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"3696ef47dac6b12b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"89cca0d91d556648\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"164746e2bfa46917\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"4beb5fd4e6de9c11\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"e6dac0eafc5d1639\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"795939d1450abdeb\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"d5d95160c9211d49\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"ed24d88223890b80\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"f243819d9f6dea34\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"6077ad04f633b2bd\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"8e2065d96116d10d\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"2bb83a441c1920cd\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"ed0a839ee9ab5f4b\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"bc958a23c6ea8045\",\"/knowledge-medium/src/lib/utils.js\":\"21382505db2befb1\",\"/knowledge-medium/src/main.js\":\"172c8c83b7647d92\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"dc5c5cfa0089811b\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"18df5ad4f4e44368\",\"/knowledge-medium/src/markdown/context.js\":\"a2727becebbb408b\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"2eb5f0d5c52dfa25\",\"/knowledge-medium/src/markdown/extensions.js\":\"184cb1b6e81602d6\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"5e87d0250fccc258\",\"/knowledge-medium/src/minimal-editor.js\":\"5c645380d56e2521\",\"/knowledge-medium/src/paste/armedCut.js\":\"37c73fd269939563\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"0ae6e7de9944bfc6\",\"/knowledge-medium/src/paste/clipboard.js\":\"e5082f05a15b1ac8\",\"/knowledge-medium/src/paste/decision.js\":\"907375e172627e53\",\"/knowledge-medium/src/paste/operations.js\":\"035731e6fa104b7e\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"ed7983a1bb3b95d9\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"eabe033935e84447\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"d2e7135042c3d543\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"c29aa54cd4c0b2ef\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"57d075bdcaba842e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"6bedbeeb61720c56\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"5a82265f8f3373b2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"cfaff1a132c3ae2e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"1f971f7b3aa9262e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"bfa4643512f04a95\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"26b6eef01e2d03e1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e3c73160636359f6\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d39376783df81edf\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"04a73ac64cb79f90\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"ad5fb45a2c14340c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"3591fec01f2d3a02\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"aa5253b5347c49c1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"153c814fae06d197\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"3c8e8957c17488e9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"addc12d42afa29ea\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"f7edb678085be820\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"ca0dc8d7d01bc63e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"d3afa3c8e492578d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"30195f66d2df873b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"0b8e1f3aff8d6f19\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"15e18f92d736086a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c989e01bbb5cddaf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"768757ce7cf46c30\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"b45e2875ab4731f2\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"97a3dca191e325f0\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"6c65f68b6accef37\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"1732dee5171e8509\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"768c7de5500b9cdd\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"8959fa77705acaa8\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"64e24e0b783c1d63\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"92a5e163a0d46807\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"5838009c8bf2e947\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"606b379a6e3e817d\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"1643eda5b1900e07\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"57f50a03aef80dd7\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"08bc89b5a6331f4b\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"9b7756c2fbde8d06\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"e25bfc1e47fe7170\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"8f38e6fcb7a6d008\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"7e72698a3368d93a\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"01ede55518dde809\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"98e250d33eac99fd\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"bc673a4ffe0bbf99\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"3d57d7611b8bc2d0\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"97e6bc1cd60e880c\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"23b1c38992e6a99b\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"3a31df05d38421d6\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"c90463eceb164b3a\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"f39a73c2a9e63c66\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"b3c42590f6a5186c\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"7ba7d73dc772d17b\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"15bfeed098cb953d\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"d0699f3682a94cbb\",\"/knowledge-medium/src/plugins/alias/index.js\":\"c571878c9287dd62\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"ed59478924f902f7\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"dba01f0c66628e3c\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"ae5947d45ddb5fa2\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"3c7c7ccd61dce638\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"950872ac980573d0\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"29be28117b64f03c\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"7c958611543d90ea\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"444fc0835459dc5c\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"1bedb131b050c3f2\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"73ee7fc9d2db3077\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"557c99f167f7329d\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"8a15b0afe7034074\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"1fb5863548decf0e\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"8ef606b616d67a0f\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"2684aea89722ad63\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"20dab6338373eabc\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"b17ea380dcb6a071\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"a8eae6a919773ec4\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"42a61c71f9ae4516\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"52fd526ab004e191\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"f78704a628d29fc1\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"982bd51e6f2dd025\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"d2216ca13f5522e1\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"bcef2988a934c474\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"980541cb36dde778\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"1d57e50c6763b349\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"c66c4a2c011f965b\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"7d6d43d807f4b9e0\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"83649fa56dc49085\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"0c239148a670aa43\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"2ff5fc3fe4be8f2c\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"a176d10ca1ad9234\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"04edb56b778df34e\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"c707383d064085de\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"ed5f054efbf6b114\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"c5fa8c580d276cb2\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"01f43047e5a04797\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"38f0f835b5ebd193\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"99af10fd4eb74b55\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"601b801bd4638187\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"cc3ab9f841488085\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"adc1c96b040e91c3\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"8e218c632865aeb3\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"83e706110a27c507\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"9b7b19e576c9cf39\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"4c8e3d35ae9cc801\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"1440b93de0fa950b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"4c6327915dc271b7\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"2d682a282cc40849\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"9120f48dd2c4c598\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"d3ec5497d72f3804\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"50d475b83bfdd2b6\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"9290f515249a7a06\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"1c4360bea2d89bca\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"0023e6fef352d9a8\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"a2ebb175615b70d4\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"18746448aa52ef25\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"110e44b8d019378c\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"3d8c5d08c1d930ce\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"09080e6de44036b8\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"06e90a85c1d66bca\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"e0537373e36a6422\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"2b0bfd312a434bb0\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"2b4e22165bd3a3e8\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"11a0ff0e4a98c8dd\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"da57e977bd782171\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"7b57ccac12dfff17\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"d4c3ac762cc271ab\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"78ac10a6036840c5\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"e9c636befbc2b919\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"d7cfa26339705c2f\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"4b7be37b3f4454c2\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"287f2587d4b35645\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"a305b953869d5d6d\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"cfc998dbb70901ea\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"e3fc0dd414f308de\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"f3165fdcadde7ecd\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"c6602fe7c5b97f0c\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"81510a178ddc30ad\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"180b080e0091e777\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"6734741b88a0886d\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"c6cd3a352bc3c9d7\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"1b9076b1a77884af\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"daedde89181c66a2\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"47b75bc29b486646\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"913c37ae2c90456d\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"b43722712ab72977\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"ba22eeb63882211e\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"0b6342bef0ff015c\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"b0e2e8f79c0dbd85\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"41a85be3c83602af\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"6f9b6555b8e7372b\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"cfcaae000162a327\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"19b895ddedcb3d8c\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"2ee3fa4b00f380fa\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"5456d962d10ecdf7\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"f325f02b858c9e6e\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"f585ee4bd076b067\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"9abf9460f37977eb\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"121e47cf24ceffa8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"36ec500a5ec74086\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"bac9e0cbe048e383\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"eba6624c95e65115\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"a7db0e7a12968212\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"e231486d7e0d908f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"fa9ac26aee6b975f\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"67bc95d056f9c875\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"90ee248697c26816\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"2c997a9a0523b2bd\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"c7678faabcce9e0a\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"85d88d1563534119\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"51d3b139b5d2d36f\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"1677b0612ebeb152\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"6b145d3ed93fb245\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"bea7a12aa70b745d\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"327778ab5757ea46\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"5ea05a2b67003c6f\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"90a705d03f53454e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"f4d5726f572b91c4\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"2ac956991d940339\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"5dab7a8705b664d2\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"1fe7ee2ec705a887\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"8f92d3bfd90f5e9a\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"b725b559b50b11f8\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"3c6e2bfc943a11ad\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"6806cb71b31ce383\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"9b5e827cddbc8364\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"663e37188e6dcbd8\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"6b41f67b58abc887\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"d5613a64dcea5b73\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"2597ac6d1a0381fb\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"28167a423725ff0e\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"cc44c9ee661d0ac9\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"41e8d028c688c147\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"539a999862b0a6c1\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"d4932918babb9390\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"316b7833dc335534\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"526678390cce5acc\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"4b59b81dd6903e3e\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"7341b010cb2be727\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5fc37b49d709b263\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"ebb77264427d8529\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"cff05d35f5fe0c3e\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"4144c434b1c4ce11\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"4b1043c9aef0489e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"2dc81f276cbdf350\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"22c397f608827496\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"847424dbe2177ef3\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"7b204cdc9813e49c\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"d5924b308092093f\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"7f1ccf431031ab21\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"cd3a85c1d0e58f48\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e8c50daf2c1b9607\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"352376d2df1b0274\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"9b4884f08e41b88f\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"7adc4da16bb923c0\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"a2d5c0578d50f4fb\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"b3e85448d05bf593\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"6141829c8c3ee3f3\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"038d599c5bfcbee5\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"090b5a6388923ebf\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"2573c3e82085e6ca\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"6a46511f77a4ca54\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"32ab1fb1b0096430\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"37749f4806afeb82\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"0f58ef03df375dfb\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"2ce0ac893916d15b\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"326f9d8e69503115\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"ea9a6810928f7960\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"e12bb3e925ed7a7b\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"e6d7acb186091a55\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"d7d6e21740a4cd36\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"ccc591fa86cbf415\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"aa110280147e1bfe\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"3734055c19a5aeb5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"086651d83d350c18\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"c33f527f8ec49945\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"7894f447de6b7bfc\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"8f8bcfe9dbec2f11\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"b489960f168192a8\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"297b23ac2f919f23\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"31e23149177c3d67\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"abf051607fa9db08\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"77c33665d786f2ba\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"50d6b16e4b342cfc\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c09caad987e9c46b\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"3070bbbd5d7f6500\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"e270e072e785fa6e\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"117f2e73fa3c80fe\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"094c0aca6c13b39d\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"efdbd50e67bdba90\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"79a98313d5fa6732\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"84c6fc69c8dcc945\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"a010cbeab5b31fbd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"c5bd30ec690cd6bd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"290fe30b65626d37\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"5b2403607138952a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"4d958f25a40b66f4\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"e86aae00e446ae0b\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"65b7bcae166dcd1d\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"51b8c02e79c81cf4\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"bdb3e3775e23aa28\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"d53cddc02e86ff7b\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"a9641b89d3da569c\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"e208dc4894b841c6\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"a7ac7cbf128d4318\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"41bd891b2c9bc0d3\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"ca7ca63df7273a79\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"98066bf296c0f565\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"31cb04fd6bb409b6\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"d7cf5ade2d4ab4a0\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"78d3250f62b56894\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"d4b2c94446bf1699\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"0886e144f59fbf54\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"fb6228f049a273c3\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"1bf41183cbd9e669\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"a622f8aff6588c93\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"22545231bcd099b6\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"f61f44e9fac74f6f\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"33216d8cd3ea8d4e\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"c05bf19abf0f3f58\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"69de3786d75f3306\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"9f7b2a0ff309f892\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"2b8773c9acd5d571\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"2015bde221c65cbd\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"8184f2e4fcbf56d0\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"5634cb32b8fabfb6\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6a69e66170484b5d\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"9634997ebbc76cd7\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"9d66860b4ec06fad\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"a4f09b35dececb86\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"89f0843f5dc35b7d\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"ed37e1c363e107d6\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"b185df5d0536d443\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"e0d92cf46a7cff08\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"6848b6077f1b225e\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"ee6eb6d0a8a61525\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"a32bc9751040bf3d\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"7128956c0640598a\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"7084a2b7e8eca388\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"5ccbb270fd62b323\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"693d995178b49358\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"7fb8ee9003631e5f\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"8834015c374985a0\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"27ade5f7308330f8\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"9967186eb67f5e35\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"b99839e0252801d1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6d402e04278a946b\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8d4f673c565f22f2\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"0958ded72503796f\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"8c816f4b3f1303ae\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"154f3a2166fc3a94\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"090566760ab290aa\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"29239195058b514e\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f3b4f1d09c75f495\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"81e132383a7b7712\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"a874ddd02df2d128\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"d35374cb8f661aee\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"6a0ca8f2dc4a9539\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"512f2a0325cfdfb4\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"6093d47f1a47ae83\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"155d9862b6d62a16\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"e7ae2ad8d415c13c\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"73e16ca5853a8441\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"763b63dd7f026c8c\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"3fa8024fa1d6708b\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"7244cc93d832b43e\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"f7a7c3f55b8d582c\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"97d1779aa7866e28\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"4468bd77b419379e\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"b9c8ee748181d4e1\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"cbab40864326a286\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"e0f9bbc0241bee39\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"c007363a908c352a\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"4263cc77896acbe8\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"79f3e693dd92458b\",\"/knowledge-medium/src/plugins/geo/index.js\":\"48666376f5e3efaa\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"f892d372dc63aa96\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"2eb03ede32bfa395\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"c6c82ab7324652f9\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"9eaca97c2d6a68b7\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"b7c1e3971d569a9d\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"771ba297bdac012f\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"e219dd460d9e7726\",\"/knowledge-medium/src/plugins/geo/query.js\":\"fb3290e011e65bee\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"8906ce0ba3012515\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"0866ded8307b3716\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"5f4b29f888956428\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"82c3ee2a15f56d39\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"a50329a2bc5acf40\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"1eb187a82e4ae99a\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"0d1aeb8574c09eee\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"4989f3c41ea78c4b\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"f1783762432a3daf\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d8681cddfd76c56f\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"4bc5ee232ae99703\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"70f4af92d82f3cdf\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"a665af433aaf9219\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"4eea93fd28bdf2e5\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"7176c121e4a92f65\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"a84685bc8ffd5e17\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"34f6a8b68f71377c\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"27ae52f36ee380bf\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"5e35338f0f94f7c7\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"a89422e1f4ae18d9\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"e8ac4bfb169457ab\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"ba1b0fdbb1c7e3fa\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"15f65152a22779d2\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"d7284919b3b43956\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"6c3847b26da04dce\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"f1ca322fd0d466ca\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"9c689ee2b76ea1c0\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"0e1172ca9eae3211\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"596e1899c792b712\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"f81d864b3360c33f\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"a9bba5dc240af496\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"b6f57e0c91abe5b3\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"7e7ee4c655a60465\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"64899dd15f73b380\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"70b0d4616495f4be\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"d29d7dc50370932b\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"4b8b02d818f245fd\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"61f70385061c8d53\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"5b65c4956df52616\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"45539745dca5cdac\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"972d571895319f60\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"b04ee5e5ae14caad\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"510d404651adaa2b\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"2ffe7ab844669a06\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"3aa82b65024241fc\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"f006f2d2c58ed1d9\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"9e8ffce040258e1f\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"86444db524babfc1\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"e7abc1729dfe292c\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"a90b0092d9d38086\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"68292a21caedd190\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"48ba2421721a9b87\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"373c4e2d4a9a40d9\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"78c57f0e1203d934\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"4db26aaeaedc1f6e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"5a3f633b2693044e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"b4456d3349bc0d13\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"e9c96977cc1ac790\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"1ef7b45bbdf63cc3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"2cea1b01158ca2f3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"4d38b58e8696d8ab\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"800c3625fe08431a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"fd8093eb65d8b1cd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"bd80bb3ddfe4d81f\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b12d4707c7413627\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"50dcf3579bec8653\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"c9c4086dc6d02e81\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"92729c260989b955\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"9a41b7be2ce9c67d\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"6ec3667200bd37ce\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"8f5cfe4fda6569dc\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"ffd1292b5398ed35\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"182ddfb6d3e1c02e\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"7c2b0138470a9364\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"337ffe1af5bf9e3e\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"fbef3fc82951386f\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"59820bc87be4c68d\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"cc572aeccb45a3e8\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"d28da2bab6cba3dd\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"bed4f0612688f67a\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"5bf5e80b4c3b571f\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"683fe0d6de60510a\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"6a29047d49000143\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"1b41ae9f896c03de\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"807db957cb68606c\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"38ee85818f72c262\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"e7cf95ffe27d8ef9\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"6808fd4871154fc8\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"6bb139c69e5ac42e\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"25a3399bf31befb1\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"e8d07d7877b93772\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"5d211179ece2d05c\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"d95d994d80fbf072\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"42b87f31d180cd58\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a7a81996709408fd\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"17b0f26f3c7f5b70\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"7a71aca3b83f0a94\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"5f2914c6221d4adb\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"803b71f708861822\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"d32f9901c0adb8fc\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"dc98c2a482539b86\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"cde9fbe98cbc488a\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"4c62418416cf6cd1\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"881c17c3994184d7\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"23c8b75d98b95068\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"0095bca32a3590bc\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"8da053482e88008d\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"b1842a1b8090e222\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"3d27804760647562\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"fde28bd3dd1677a1\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"df53e3b93243f04a\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"f4028bdc698c348a\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"8b35ad5e83637a43\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"2b966920f1a73c6b\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"ba05691b6d14059a\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"fe998eaebec5a5ef\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"9025a370dc1a26bc\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"6e51139360fc5c40\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"831af0465ccb6def\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"9da689659a00ce03\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"7fd51a89c118a77b\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"8c2d48815da77bb6\",\"/knowledge-medium/src/plugins/recents/index.js\":\"a1877f9e58333db8\",\"/knowledge-medium/src/plugins/recents/target.js\":\"5568637d7a6f8298\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"d73b38b3b09416a0\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"9a5c8416ba3710eb\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"b04d3acbe12f411d\",\"/knowledge-medium/src/plugins/references/index.js\":\"95d9e6f6422b6eb0\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"d7b4930bb9062c0c\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"cf72f7088b1b5b7e\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"c665cb1d3bfe0a49\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"238db27ef56b39ed\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"5be931f4ea7df301\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"eccd5403f3fbd103\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"fe5e51cb605f3cb9\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"9b624e2a003988e1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"6cf718047cc3830b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"2c1c3a91cb41a29b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"7b24389dc770a546\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"e1a3b44f650bebc3\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"8e43d24adbe65faf\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"f35231c43ac58a48\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"6267c5c0c21a366f\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"4298abac0bd8be42\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"1e82a74fddac6a1f\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"2b423b8281de6a55\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"52587bd3b48220a4\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"9e943e68e5fde473\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"b5e67f8a6e497385\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"74d9545740ffeba1\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"0f27b4eb11b15b12\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"72ae723678a7c638\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"14fd9e059ecd81c6\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"3a3a6abacac45156\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"ce888d18c77b01ad\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"a7035d11ec5c6fe2\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"3ca265056cae9b80\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"d063c1bb087021a2\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"6f1fad7cc332a86a\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"0acaf3ac93b71d4e\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"776b154e0b6032e0\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"5b6a0b25a44a1e80\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"6f1b3f6096283357\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"7964c37c513fa79d\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"afc359b2724e98fa\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"596832f709e2a122\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"4eeab7e16f545392\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"b6c1d7439146ea05\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"843fd2c635b0336c\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"332344d6a2655ac8\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"18c51741b61785ae\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"8d5bd9bb0fd950f8\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"a60bc03dd32f195c\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"ae550779fb4798ad\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d2d4212a9d8f5246\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"c141d03b1cda7dcd\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"33a62a940bd9677e\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"b9961fa4f99a9275\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"7e2aaa3ad4e39b55\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"1892fe1d1e9d2614\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"081a92edc793ef40\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"592c1bbfe33d3da6\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"22713ec1f117a21b\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"054930d93319876c\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"64481e7aa44e11be\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"d303ca3344b913e3\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"c133c11fee0d9d28\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"19fc3454a942f1cb\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"993dbe413ca47c91\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"7b6261d666f439b4\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"fb611a6ff447c5a8\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"7f1138a8dedcfa86\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"53f187a3540448ad\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"a703b9cdfc72689a\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"bdc6f5df407b138d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f3cf4f272b6d9645\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"972b4c955407568e\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"89611b62922781c2\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"e1a8850cd1d169a8\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"c1613d9fe8037e8b\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"9c305a6235984374\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d2108edb8569ad73\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"e0f70f69db8fe32c\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"ab86691c496832d0\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"a8e4fc58a850a2bd\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"a20649bf981a8ba1\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"b3091752a2dd3b7e\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"efed9a22b71b0c50\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"fe366dafd1d1da5b\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"302d82a74f72a5dd\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"4bd23d99ae3db002\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"7e5b743d0e8adc6e\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"5524fb7e8dfeabb8\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"5f8440d07a2b922b\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"9e8f134808598998\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"61f65a2597d4cf93\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"4206e4db86f8db6e\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"6ffddb876a1e3f88\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"fb12674ce16a9343\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"1747af89dc0d52c7\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"58b76b0f7a476adc\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"220143cb5f290d10\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"c83df304f8b7607d\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"caa4c0ef9d4c4e76\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"406f1c23142e224a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"08877d081bec199a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"fd6059a35f9d1b60\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"e0927e22aada86f1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"f35fe82985a74fb1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"b5b78f8c79c7ee9b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"fffeed63873b00d7\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"b2c2efec9e367f12\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"db20f1ebf5ca23ac\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"b734d7b1c50314c9\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"2d5e3b27d88a7d14\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"2f03fa4b355f798d\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"f9b7aeca107ee442\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"49db393575ac45d3\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"4878569c795a34ba\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"9df4ff0f69bdce1b\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"354551b003c9bdbe\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"7816189e371f5d6a\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"e76eed1c470e623b\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"977a8ec93faf5caa\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"21b546173c37b75b\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"84b50df1c2afe0c0\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"6e55a7980fc91e76\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"cf33ee5a405bc2d5\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"aef3a9bc837a81f1\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"274b72a4cde25f5e\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"f8d16fb7afc476cd\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"99e4d7494c2b0462\",\"/knowledge-medium/src/plugins/tables/index.js\":\"de25c5433830f30b\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"97ad6cbc90600bd4\",\"/knowledge-medium/src/plugins/tables/model.js\":\"8f20e48164583713\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"065d74478bda0b49\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"586cdbbae269dd47\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"8e1f6d4a229a2c7d\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"742c0b349d0b8a7e\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"8c6d4034dbeb5d17\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"36fda6045bbb11ef\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"44c4c8116857751e\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"83f77aa260f28315\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"a6a1a6db000ac86d\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"fdff8a24dfc9f4bc\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"8f4d0dd379e5bc76\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"f79998760541896d\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"23f61810f456df37\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"88c388c2e6774650\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"35691ef43192fb36\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"5fd0740ea906494b\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"8fe314f19c5cf1ea\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"2758ec44cd210627\",\"/knowledge-medium/src/plugins/todo/index.js\":\"7c9ad0474fc9014d\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"77fed86753a5b6ea\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"6cc6c435d3cd338a\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"fd8695503ee5ee3f\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"c73a77257f4f32ea\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"8593515fe4e0a45e\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"2b721324e0167779\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"d71b81cac2fbd67f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"0b0887a54db58288\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"23efeb5c71faa0cf\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3d4afcf36c57102e\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"347ecefa0d715319\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"0345f6a0fc481900\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"dcb12a3f8db83e7c\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"2dfd7697b9ae73e0\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"7ec249a33479d78a\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"3484fcba122aa52e\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"bbea16cf33aec6e3\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"327bca4f5598508f\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"7f97f3e8e81aceeb\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"3589afc7a0a030e9\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"b82cd6beeeaffd94\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"6900ca30f1a0dcb1\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"175eca792fb794f7\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"b50560c3505c0c96\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"ede2c63c7b760981\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"b240e7abd7fad937\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"31211aab3059bf5d\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"0ecdcb8352c85a97\",\"/knowledge-medium/src/registerServiceWorker.js\":\"c2545d9d80d0b8c1\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"bbd7b29304958c4b\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"b678f6beeedb0472\",\"/knowledge-medium/src/services/authStorage.js\":\"3ef4e10481f8bb91\",\"/knowledge-medium/src/services/powersync.js\":\"0b7f019c27534ec8\",\"/knowledge-medium/src/services/supabase.js\":\"9047ac853c5b1034\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"4a8c60197ec0a419\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"d05175c7308c5264\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"345bb3c3d6c27069\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"d48f169810ea1ab0\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"64f134dc4256ca97\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"dca1c5f864aef3a5\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"7d59730cb42acec8\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"2e6ac9121c8d94a7\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"c55b3926bae53885\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"adbd6c08d81e4f3f\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"bace52a70d182cf2\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"8b9ae1084630081b\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"fd552cb944a456f5\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"6b00bf47f06a6907\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"efaadcc12203d9a8\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"e55261909696545a\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"1a704d57232d19c4\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"e7f92fcb5b9206c7\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"aacfbd2f6703ccfc\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"67e094e77b963083\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"d9a967251b763a8b\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"96b11a1903a14ccd\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"42145ebdb1bce61f\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"94a041ae06e90772\",\"/knowledge-medium/src/shortcuts/types.js\":\"9d8d12f44c63805e\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"e98d977c8faa1c82\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"0728f8582bb5ac2f\",\"/knowledge-medium/src/shortcuts/utils.js\":\"8087809460f529c4\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"4b88f1cce6096e03\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"3dfab3a3719d5158\",\"/knowledge-medium/src/sync/byteTransform.js\":\"926605e555040060\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"bca6d6e3b2d974c3\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"c52e7f7e76b173e4\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"0fc6f80d3b9262bd\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"a195fe2298ce3ccb\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"ea629335b35d8834\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"e0bf00468afcf0c6\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"e6679b4e110a5f2a\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2105bf1a46b4968a\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"8b7c6b51105ac629\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"db25e8d36ac0f3c5\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"f48bee73254cea74\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"5f763787fec07c71\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"7f5090b8b24b3d63\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"368e434fd28f7e9b\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"bc7efcc807c0b79a\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"b4b43d44922773fa\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"c7d6c7f69e07e7f4\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"75dc99df8275b8ff\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"e4e495bc58e99581\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"0fb37107792d8e24\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"fc940669e6d54cc7\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"d1dd5f4bfda42ba3\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"e6f01aee393cc9b5\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"75364cf40298e5a3\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"0aaf30f2770a5ecc\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"3a5db6409d34bc79\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"d497e81ef9e08bf7\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"8b454f32fef989bd\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"4746f4d234e30719\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"c558d5f0c3feb06c\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"84027808db83bea1\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"94642438d179bf78\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"9129e5fb6f07ab49\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"5a0bc256c40cf699\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"08453dc19b92da42\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"198c8edecbe17d9d\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"f3fa4e1f464c5e35\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"569b3d1aead95605\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"f4b18497179633d8\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"fa5cfdfe0457205c\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"74cdb840267a30d4\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"26372a4c82968569\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"0324cdba842bf90a\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"e14b07216987202b\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"6d3930f9eff358f2\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"1d34cc4fd9954bdb\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"020cbc730535d49b\",\"/knowledge-medium/src/sync/transform.js\":\"3eaab2f69b57f85e\",\"/knowledge-medium/src/themeBootDefaults.js\":\"e488dfc20a4018e7\",\"/knowledge-medium/src/types.js\":\"3dec30cc5540ef82\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"244a7241e98dd88a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"3980af6acd5d621c\",\"/knowledge-medium/src/utils/array.js\":\"052813545165730a\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"c9c49cf588f61d7b\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"0e0d61beb29727e5\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"9ed0ac7b824f0a0a\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"e1e4d211662d5704\",\"/knowledge-medium/src/utils/callbackSet.js\":\"23023c94b7047522\",\"/knowledge-medium/src/utils/clientId.js\":\"4b655e2027fed2c4\",\"/knowledge-medium/src/utils/codemirror.js\":\"2dce057cc8b20cc4\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e1a1ecf58af916b4\",\"/knowledge-medium/src/utils/copy.js\":\"942a0e76baeaf18d\",\"/knowledge-medium/src/utils/dailyPage.js\":\"cf6c21ae78a4fa50\",\"/knowledge-medium/src/utils/dbForensics.js\":\"5cc53f906f818c7c\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"8e744d928209505d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"b613451fbcf95ae1\",\"/knowledge-medium/src/utils/dialogs.js\":\"0f977fabb345880f\",\"/knowledge-medium/src/utils/dom.js\":\"7e9f56d40120874b\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"060fb7a48627218d\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"28d4f9b95e3d2579\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"c522714e936a631c\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"33253ce3bedf3cf2\",\"/knowledge-medium/src/utils/flipSlide.js\":\"9b292a3cf98200b3\",\"/knowledge-medium/src/utils/fnv1a.js\":\"b39135ad693b6059\",\"/knowledge-medium/src/utils/formatBytes.js\":\"d38d3c1536c6d4b6\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"de32cd7382de853f\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"ab982dd19cefcedf\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"f85b221aa212d230\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"c2be555ddf8ffc67\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"11d814dac313cc7c\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"dfa3eb76891e3d08\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"d67108cab7543384\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"7948563349ff76c5\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"804de9c0105e6aea\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"d26baa0ab45c8efb\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"02869d5a717776b7\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"158d99fe8ef75c30\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"639f5c447a5bc1e3\",\"/knowledge-medium/src/utils/markdownParser.js\":\"c4cd68c77f7e760f\",\"/knowledge-medium/src/utils/memoize.js\":\"b7b7d7c4bdfbdcae\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"6e45330eca2910ea\",\"/knowledge-medium/src/utils/nameList.js\":\"e051f93b9470efd9\",\"/knowledge-medium/src/utils/navigation.js\":\"7a43bc244bfaab2c\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"daba7dfd5ed4fff9\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"d4712c4d758b2f37\",\"/knowledge-medium/src/utils/panelClearance.js\":\"03397e37e253a5d4\",\"/knowledge-medium/src/utils/panelHistory.js\":\"3a45d385e0d53265\",\"/knowledge-medium/src/utils/panelLanes.js\":\"dfae45ce62233a36\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"2f90e5f6519db599\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"2cd67e5262accef5\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"68214de948f9f837\",\"/knowledge-medium/src/utils/platform.js\":\"016c538f3a8a368a\",\"/knowledge-medium/src/utils/pluralize.js\":\"408012d8af101406\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"77ea323049fffa6a\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"061af745183ddc8d\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"3f979165130492cc\",\"/knowledge-medium/src/utils/react.js\":\"1ef3c5d850cfd40e\",\"/knowledge-medium/src/utils/relativeDate.js\":\"cb1cba85dd9d4f15\",\"/knowledge-medium/src/utils/relativeTime.js\":\"e546f8cbb826828d\",\"/knowledge-medium/src/utils/renderScope.js\":\"4cf4b922b636cb3c\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"6c88ad06e2163a68\",\"/knowledge-medium/src/utils/routing.js\":\"9417b6109f8a5755\",\"/knowledge-medium/src/utils/safeMode.js\":\"97f55b12dfcc483b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"f96f1b572df8ce5d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"97c8cb1d8e0dd10c\",\"/knowledge-medium/src/utils/selection.js\":\"17df90add0f35489\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"69807a2a3f35f2ec\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"379da1c5ca5ac001\",\"/knowledge-medium/src/utils/state.js\":\"df9e6a66b0a6fd2e\",\"/knowledge-medium/src/utils/string.js\":\"8c21272410c0094d\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"e093dcac890da347\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"85a61c0331102a81\",\"/knowledge-medium/src/utils/toast.js\":\"2c1b6fb56d640c64\",\"/knowledge-medium/src/utils/toggleStore.js\":\"2572ab80a6efbddd\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"70eaaa0f2811f6fc\",\"/knowledge-medium/src/utils/userActivity.js\":\"aeab8898defed897\",\"/knowledge-medium/src/utils/viewTransition.js\":\"cea2b5e3ecfa64df\",\"/knowledge-medium/src/utils/viewport.js\":\"4bc8daddd6446d39\",\"/knowledge-medium/src/utils/webLock.js\":\"ccc184ef7fc99af9\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"6c8ad85a3bf89620\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"f3957a5724114875\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"d879499473c9f89a\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"feeb2bb78c2ee14d\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"6aa2cb217cbf5047\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"80fb3c4050bfb06e\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"1d93b0d80a425e3e\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"71cd0f7e33bcd3c0\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"49374b905585cd5e\",\"/knowledge-medium/src/vendor/react-dom.js\":\"5bc0020de82d4fcd\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"244e9675cc39d4f8\",\"/knowledge-medium/src/vendor/react.js\":\"4b9821f9751fab3f\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

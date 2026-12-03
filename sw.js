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
		buildId: "4a58d3791334-20fc7ae0",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"6f3f11a50a3655bb\",\"/knowledge-medium/index.html\":\"6f3f11a50a3655bb\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-BXMapomu.js\":\"09ade541f1988bd1\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"ce9271edad658437\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-b9d94w3D.js\":\"689ef8ceb5e92842\",\"/knowledge-medium/chunks/FacadeVFS-DiVZU2_Z.js\":\"babea858051f501d\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Nx1Ejamt.js\":\"8ba12c50c36da40e\",\"/knowledge-medium/chunks/MemoryVFS-cs4QimTY.js\":\"c9323c3d3fb8231e\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-UNBNltLU.js\":\"050c67c3bf8684eb\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CFgquTvA.js\":\"5a0829479be56b0c\",\"/knowledge-medium/chunks/Preview-B_7s7Fk-.js\":\"0a5d484294650169\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-pMuM4eKz.js\":\"8500692e5d99ad6a\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-jT44y74V.js\":\"f87a808bb378669b\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-FdVt1qJJ.js\":\"977f225e6f1a5ddc\",\"/knowledge-medium/chunks/freezeExtensionImports-MBg8LJ2z.js\":\"06394d0b1cb53537\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-B3sfZhyB.js\":\"2ac0c564ddc72a66\",\"/knowledge-medium/chunks/react-B7ykwFCc.js\":\"4dfc070c2c483257\",\"/knowledge-medium/chunks/react-BtRO7nT4.js\":\"1a7fd555f839d401\",\"/knowledge-medium/chunks/react-CbnGxYX9.js\":\"4163ed7f4e771d77\",\"/knowledge-medium/chunks/react-DOOoP4nP.js\":\"e202872948cce719\",\"/knowledge-medium/chunks/react-X2WQIoAw.js\":\"35795c60e3cdd020\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BvBkcSmg.js\":\"a5a1069f0f97c188\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CQVkYRRK.js\":\"20e9160361471ff4\",\"/knowledge-medium/chunks/react-dom-server.edge.production-ijalpduK.js\":\"f75d31ba21e15330\",\"/knowledge-medium/chunks/react-s2z73XNx.js\":\"92c4b371d9ebb8ea\",\"/knowledge-medium/chunks/react-w3p3RkFF.js\":\"665917259793dcb1\",\"/knowledge-medium/chunks/server.browser-DkOnYtV4.js\":\"5d4e415fa0810941\",\"/knowledge-medium/chunks/textarea-DGf2zyp0.js\":\"c623980829e32fd5\",\"/knowledge-medium/chunks/ui-zePxDfaW.js\":\"85dec581dfd9d2cf\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"d658e4aaac1129e4\",\"/knowledge-medium/src/appUpdate.js\":\"f50b4a08a405ebd2\",\"/knowledge-medium/src/appVersion.js\":\"6ec92dfd2f225151\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"12da8a1bc5e1f267\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"6a955ec24533cac2\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"0474404e0258906e\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"80e9f53883fe0f26\",\"/knowledge-medium/src/components/BlockComponent.js\":\"4d84681776f2d453\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"9005b8310cb87a80\",\"/knowledge-medium/src/components/BlockEditor.js\":\"1d9ebf9620329816\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"c6e7427f1fd43a9a\",\"/knowledge-medium/src/components/BlockProperties.js\":\"8d53ad9e8d3615c1\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"839be5395ecce0ae\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"924d07219586c6d0\",\"/knowledge-medium/src/components/DividerHandle.js\":\"6c1ea4f15288baad\",\"/knowledge-medium/src/components/DraftEditor.js\":\"69c617de1e050f85\",\"/knowledge-medium/src/components/GutterPill.js\":\"b40071a23cbf8de8\",\"/knowledge-medium/src/components/Header.js\":\"727eea45b60419da\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"e4fbe78f259aa26a\",\"/knowledge-medium/src/components/Login.js\":\"8ed4b31195782ced\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"eb766900120cf850\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"3530c3bada955093\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9b6757b197d9af90\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a23f4c43eaa3c683\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f2ef1c5eb1c06531\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"95ba1e0a5d1a7c01\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"714f66fd4c25d88e\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"41f38619897dc18f\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"b916487e36df20be\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"fa47c17f160e488b\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"b28b1a8f7b67a936\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"9ed2bbef90c9f323\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"26c1228ab140394d\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"53b3d79e6954af76\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"164f9093ec8a6bd8\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"295d1be3e87bd0b6\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"9b5cd2ad4c4af65b\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"bd7ae9595aa55bbc\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"c7ff54173f5184b6\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"7b59533a8cbb475f\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"aa05b004ab202334\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"a9439f27fa965515\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"7eaf454f7fa93a13\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"75b9684efc24ceac\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"640d50fd8d24f9b3\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"3053c53c51cd0ff1\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"271a07d12e1aa427\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"41dd312b0571275e\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"f947bc8df708b523\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"e88cf277162e6165\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"ae1f116701ae3d70\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"4e87fb498e7fb922\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"f5f83be671d06166\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"b2d154449e25d5fa\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"89cbc115af6a20b0\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"003a5e9fe7c7e684\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"dbf34a8fd4039fa6\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"5d4670ba395093d5\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"9cbd9391ceceff29\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"32f9bb51280a334f\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"c48c4a0f1f31ece1\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"0197ff5862610154\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"1c734ec87ca2954d\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"17b2d0bfbc2620e1\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"e5a51fd0a424190b\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"88515a8f2b8dbae2\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"2ad5064b38040847\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"8eae676394d84cf0\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"b52243084b66cbfc\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d6e593424ff68869\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"795861ef57a2b2d5\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"3abfdce19826abb1\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"2662028bab973957\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"933197ee349466c4\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"cf60d395bde968cf\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"fd3a95230a29066a\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"2e40949d6e31f20e\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"5d9cef8a069c655f\",\"/knowledge-medium/src/components/ui/button.js\":\"38ca125f1d61edd6\",\"/knowledge-medium/src/components/ui/card.js\":\"d991b87b8f18a41a\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"0e00a66b51eba520\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"709877539f67f37f\",\"/knowledge-medium/src/components/ui/command.js\":\"d054267ce6305477\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"24abcf121cc2b868\",\"/knowledge-medium/src/components/ui/dialog.js\":\"f5c1457c123c14d1\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"0c8c3078750533a9\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"c50e91f7dc55e9bd\",\"/knowledge-medium/src/components/ui/index.js\":\"1114b8728735e00a\",\"/knowledge-medium/src/components/ui/input.js\":\"4ff49b76447b6178\",\"/knowledge-medium/src/components/ui/kbd.js\":\"e9323e8ced184f5e\",\"/knowledge-medium/src/components/ui/label.js\":\"4961ab960ebefcc0\",\"/knowledge-medium/src/components/ui/textarea.js\":\"62c1f69c5f1c6688\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"442f55dc47258084\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"ca110ea90f85fe3e\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"9d95e23eedc2f5e9\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"88814e17d88737f6\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"024ac6c936e58454\",\"/knowledge-medium/src/components/util/error.js\":\"3fecd45d35a70389\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"0fb4e1b6a010506c\",\"/knowledge-medium/src/components/util/suspense.js\":\"4b05630ea7c17e8f\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"643ebae0312dfea5\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"4d593aca0b2caa49\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"952b327a9063eb7f\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"03afd5ea81559026\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"d4c4ff1f2843ce79\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"a21bb703d29a1626\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"c531f8266eafe4bc\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"ca44d0f641030280\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"261e807304c8b11a\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"5156d2958402b557\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"e42be520442babc7\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"1f81f16922e125aa\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"acbff7bd97bc54c1\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"f4cb235e49bf3645\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"88b409c0374e82d9\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"82be193da1730aa0\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"23ea313a6748806c\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"319ced1af3aa01b7\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"01e105cc48f2deaf\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"960169aa24fdc6e2\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"6e4c43ed43b21d8e\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"f68ccd08b6160013\",\"/knowledge-medium/src/context/block.js\":\"db879bc709d8038f\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"b4ea9b4b95f5955e\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"bca70d81a6e706df\",\"/knowledge-medium/src/context/repo.js\":\"c41ca57b97f67fce\",\"/knowledge-medium/src/data/aliasClaim.js\":\"cb3145d096e49d84\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"1f100a4234d19a2b\",\"/knowledge-medium/src/data/api/blockData.js\":\"67277984218e71ad\",\"/knowledge-medium/src/data/api/blockType.js\":\"1e0f0d033d1fc028\",\"/knowledge-medium/src/data/api/changeScope.js\":\"f8a9fc3277a54df9\",\"/knowledge-medium/src/data/api/codecs.js\":\"603bf1a65adebb96\",\"/knowledge-medium/src/data/api/derivedData.js\":\"ad846dc10c05a8b3\",\"/knowledge-medium/src/data/api/errors.js\":\"86ea374774a51c74\",\"/knowledge-medium/src/data/api/events.js\":\"4ca209a68e527ade\",\"/knowledge-medium/src/data/api/handle.js\":\"55ffa23218aa6c05\",\"/knowledge-medium/src/data/api/index.js\":\"491442929348e337\",\"/knowledge-medium/src/data/api/mutator.js\":\"9020160634af03f6\",\"/knowledge-medium/src/data/api/processor.js\":\"7f65f0ee17647d60\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"757cb7152e8a7659\",\"/knowledge-medium/src/data/api/query.js\":\"0d5b14edebb962d0\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"bdbd189ade31e721\",\"/knowledge-medium/src/data/api/schema.js\":\"55ffa23218aa6c05\",\"/knowledge-medium/src/data/api/tx.js\":\"55ffa23218aa6c05\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"af688ae09d8d1677\",\"/knowledge-medium/src/data/api/user.js\":\"85ca32b14601f28e\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"cbaee1e691c3c111\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"0798cb8417799d61\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"943918c64fe84fbc\",\"/knowledge-medium/src/data/block.js\":\"2efc9481f7b6a5c6\",\"/knowledge-medium/src/data/blockCache.js\":\"029171cdc6014ef7\",\"/knowledge-medium/src/data/blockId.js\":\"9a115cdac4d377da\",\"/knowledge-medium/src/data/blockLiveness.js\":\"5cb238e09f691e0d\",\"/knowledge-medium/src/data/blockMerge.js\":\"a8e082ae80e98768\",\"/knowledge-medium/src/data/blockSchema.js\":\"e63354bc5a2735c8\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"08d9836952de5653\",\"/knowledge-medium/src/data/blockTypes.js\":\"86e9b8becd6d8365\",\"/knowledge-medium/src/data/childrenView.js\":\"2abcd1da045c53a8\",\"/knowledge-medium/src/data/clientContext.js\":\"a7c4566105faf967\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"77212a9fe2c2bffa\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"dbc692763afaef85\",\"/knowledge-medium/src/data/derivedIds.js\":\"ecfc12c7451bda10\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"38f8dbea89d1eba1\",\"/knowledge-medium/src/data/facetBridge.js\":\"22e5dc614398c666\",\"/knowledge-medium/src/data/facets.js\":\"5e3597b018c2dd33\",\"/knowledge-medium/src/data/globalState.js\":\"d9a73a0f8a7c3aa5\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"5125256f2abf8358\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"e4b557856e6e951b\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"a2dca45e38230274\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"f44d44305ae19d8c\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"fdaf3daf37776346\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"0a5e9a740e7928a6\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"38a4d550b4a05938\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"bd59ffce37eb3621\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"5d9eafc2653dc57a\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"bbfa9c1043276a12\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"3a50e877e406e04a\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"b8890deb34f6c684\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"619d3e0648a08f9e\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"cd51d5a9613b9a11\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"6798c5858dd55037\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"2112fcd82a998572\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"cab7cea247739eb3\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"a3339ed17cdd2c5e\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"2080979a276b0e9b\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"08c54ee46c8b22ce\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"4d8b65a05129b0db\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"e2b382c009271a20\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"26840e3a06fa8344\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"d1466e3bf75fdf4f\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"7bfb11b4b9520fd8\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"2fad16eb8b43aae5\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"997332013e3e28ea\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"9c0eb592812b2c03\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"61c55e47f5a0e5a2\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"c1ca6b8cfe380826\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"d81f3fd2ed5d55d4\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"e9e4ec6cd187a177\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"2ff65d3c948c0fc2\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"4213bd2146f27c45\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"ef8e51524c1e5df2\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"386deb2bc7186104\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"28fda8fe15c6b6b4\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"445d00e213421396\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"0e8108356e985f7d\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"81238533d7d3a208\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"345a7a6e103a2b23\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"8e32b4f01814956d\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"c3439f94c0d83d7d\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"c3a14d3130c78d5b\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"54e5428280cb8b84\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"85367c696a861ed4\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"056748a73bedef85\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"b26cfa8378ce16b3\",\"/knowledge-medium/src/data/invalidation.js\":\"1278d340f50c08fc\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"816e4a2938e21640\",\"/knowledge-medium/src/data/kernelPage.js\":\"e5cd33e43c9e5913\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"66b0a09a3fd04c9b\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"17719c83d87689f8\",\"/knowledge-medium/src/data/localDbStorage.js\":\"4d8df059fa926171\",\"/knowledge-medium/src/data/localDbVfs.js\":\"341fcb283bf5defb\",\"/knowledge-medium/src/data/localSchema.js\":\"2f44901564b5a24c\",\"/knowledge-medium/src/data/maintenance.js\":\"9b211126d3bf8542\",\"/knowledge-medium/src/data/mergeProperties.js\":\"819e0776f3c7d9a1\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"8ad3e7965eae10ec\",\"/knowledge-medium/src/data/migrationsPage.js\":\"df342faa6c4c7e01\",\"/knowledge-medium/src/data/mutators.js\":\"a12c12202c071354\",\"/knowledge-medium/src/data/orderKey.js\":\"aa84649dace611a1\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"367ec3989b10b028\",\"/knowledge-medium/src/data/outlineSurface.js\":\"a0a980f3aac88985\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"0fcfcec0de34b134\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"431409bd74b03d22\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"1cb9924d31d1c832\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"94f83ddf6f080c0b\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"12463a75cbc70ee0\",\"/knowledge-medium/src/data/properties.js\":\"7ee6c69e37ae297d\",\"/knowledge-medium/src/data/propertiesPage.js\":\"803d393adfa63e0c\",\"/knowledge-medium/src/data/propertyChildren.js\":\"8c304368e3896c8e\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"1203bb22b5663da5\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"d68900b759874056\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"13a85251e6d4270b\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"1986b3abf2e68643\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"1abbf8d7eaee0907\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"1b7421985973d0e5\",\"/knowledge-medium/src/data/propertySeeds.js\":\"59ef46cb9bdf3186\",\"/knowledge-medium/src/data/recentsPage.js\":\"87fe25e160e371f2\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"10415f94e6f16968\",\"/knowledge-medium/src/data/referenceBlock.js\":\"00c6ee50b8257c01\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"567f369cd83d7f08\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"8a813f45ad744cc9\",\"/knowledge-medium/src/data/repo.js\":\"a0d894884c74b90b\",\"/knowledge-medium/src/data/repoProvider.js\":\"c326b9da66ada287\",\"/knowledge-medium/src/data/rowProperty.js\":\"85cd94874ed784d7\",\"/knowledge-medium/src/data/searchFilter.js\":\"69f77073a4af80a0\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"0ab418074391dd7f\",\"/knowledge-medium/src/data/stateBlocks.js\":\"4e533ca81b114a4e\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"13963f60a9186e31\",\"/knowledge-medium/src/data/structuralInsert.js\":\"98bf787c73aed9b1\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"3975e280fa0903da\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"b87d7f791e838150\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"29826107eb885b93\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"efafcafcb7e0c8ea\",\"/knowledge-medium/src/data/targets.js\":\"3abb17620717f1b8\",\"/knowledge-medium/src/data/typeColors.js\":\"2a675f43078925d4\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"79905449329f79ee\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"a1dd0e305300fc3b\",\"/knowledge-medium/src/data/typeExtraction.js\":\"942f3416801e9943\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"b1a6fde23e0dc5a5\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"5ed42e45eae7c281\",\"/knowledge-medium/src/data/typeSeeds.js\":\"873d8b8984e08e84\",\"/knowledge-medium/src/data/typeTagger.js\":\"e38407e5c1d4c47d\",\"/knowledge-medium/src/data/typedRecords.js\":\"d46ad11ae7fd94de\",\"/knowledge-medium/src/data/typesPage.js\":\"e92e84fee483a72f\",\"/knowledge-medium/src/data/userPrefs.js\":\"af1d673ed2b02245\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f65e51fd5a611729\",\"/knowledge-medium/src/data/userTypesService.js\":\"068fca3e8f0341b4\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"939e597ef6e40b7e\",\"/knowledge-medium/src/data/visibleChildren.js\":\"63ffe9297b08936d\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"16d6a3ee2ccbe9a7\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"663dc7ddc369e879\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"ef114c6740bb361f\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"0952600efb7c83d3\",\"/knowledge-medium/src/data/workspaces.js\":\"243e0a21b9043298\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"2e6c834f8275b067\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"0ff6ff4a659fb32e\",\"/knowledge-medium/src/editor/atTrigger.js\":\"b5c72d47a426c79a\",\"/knowledge-medium/src/editor/autocomplete.js\":\"5ffe0f2aca6bdee4\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"5b265b39bf20b896\",\"/knowledge-medium/src/editor/contentFlush.js\":\"76f2953e71787879\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"936b5f1a4ef3c6be\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"03337dccabfd6b6a\",\"/knowledge-medium/src/editor/insertImage.js\":\"c1c2fe648beb63b2\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"18a3cc29f622fb79\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"2753d07446c7e11f\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"62f0d7faceb79cbb\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"63376ddfeb36c85b\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"b24eba78f400fc70\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"b4935f8f91482a03\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"ddd8e567c58e72b2\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"1a811c8ba9890d61\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"60cfa6ac8ffd9e5b\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"06d361d9b15b6ab5\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"514aa6d844093d30\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"0e62345d5d77a7f6\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"03be3519cf9def05\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"58387f6bfe4e6364\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"6abb47abc1f9c148\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"97b030501b070843\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"9e0f716997e3118d\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"6e3dc13d62bd0e17\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"a3a67cf531ed88c0\",\"/knowledge-medium/src/extensions/core.js\":\"1461ff8543b361ab\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"8dd6ae44286e9c9a\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"389770033ac14702\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"0ce1a2ed9238adfa\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"11615a7af1b902c7\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"dc56ca94bbe25f4f\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"4bd5660653b11913\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"c2688d1a1cb1e0fe\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"4bcfbe1a41cc2012\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"1220143da3648aa4\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"08ccf463c8defa31\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"2697efff2a27de40\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"91d98dce14f4d4ad\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"4573049c2c340ebe\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"167ab31dd90f5827\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"26749539f5da3ea3\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"757f57273f53b5c8\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"0c404e9ef4e9b9b2\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"c331f869a5eb02aa\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"d12d8568fddd0da2\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"6b12acb8a1214329\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"85946b5c9b060b4f\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"48bb196ceec7dd13\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"c3ed4173752fe308\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"c57b40b99cfc6a8a\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"2158d4ca6d405099\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"87804857127c1d60\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"c5cea22c04803589\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"cd89c7711b66c4c3\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"b28680a48f017327\",\"/knowledge-medium/src/facets/facet.js\":\"699cbea15f17a209\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"e730972a743755a9\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"62645c57fdc64d02\",\"/knowledge-medium/src/facets/togglable.js\":\"2254bfd0b6f20001\",\"/knowledge-medium/src/facets/variantFacet.js\":\"6538b6e09d1cdb70\",\"/knowledge-medium/src/facets/verbFacet.js\":\"1a4d50b0af450015\",\"/knowledge-medium/src/hooks/block.js\":\"146ea89d897071d0\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"6ad805fe6ace419d\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"3db90b3e9ad16228\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"e868f1bd0965620d\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"14ebec726a7ca013\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"fb9779bae370ecae\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"27591cb8d06757ab\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"e9051e0b2093c5e1\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"322812432d1c9008\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"0eaff66a0d44939d\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"c3f2b87ae9a582f1\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"d26f426368cd6c93\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"2fef4d4ad3c7952e\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"b4c9047b4ecc148b\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"f36d39383beb5c58\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"1060928424c2dd22\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"63c44d909e3e4062\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"f4d242ef6a8744b4\",\"/knowledge-medium/src/lib/utils.js\":\"c0d98803a536efea\",\"/knowledge-medium/src/main.js\":\"c4541ea11da47be9\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"421b47441a9eb5a4\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"d6033357801a42d3\",\"/knowledge-medium/src/markdown/context.js\":\"8ef03b0d03e09c81\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"33db4deaa6559128\",\"/knowledge-medium/src/markdown/extensions.js\":\"f92cf7b6b35f9272\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"e9dcd3b4caec9ec1\",\"/knowledge-medium/src/minimal-editor.js\":\"50dd4b4d6bcecdfb\",\"/knowledge-medium/src/paste/armedCut.js\":\"c9c9e201f0a00c22\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"3c9d24b340607aac\",\"/knowledge-medium/src/paste/clipboard.js\":\"dc1f793bd88ac803\",\"/knowledge-medium/src/paste/decision.js\":\"72844e02069597f6\",\"/knowledge-medium/src/paste/operations.js\":\"c89e5366311f8d6d\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"3a371e1c94a499b4\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"36a4ea88ca462f52\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"c69861b8295e4417\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"79af90131043c552\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"b62ea988d023ceaa\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"cc93bd338e83cd9c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"12d2dc0a9eb1ec8e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"b862cd79ed724ce6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"62ad2a6fd716769e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"cbcdc2979fbad926\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"aec09468893197ad\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"efc166446da333b8\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6b1196116f47ef63\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"95355f566dc0d7ac\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"f222ab4b09a2d145\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"1cddadba6db90c63\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"307ed5f1c5f657f9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"f947ca8e70801329\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"d605dd9be99c06f9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"e7e8976af868b822\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"696e908687d8efda\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"0eacc4a85b69ecc9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"e7595d19facb0fda\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"41c0443076287ce9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"9e8ec21401109fed\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"33b83f564e75d1ea\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"1a168fe072b510a5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b54c51e19e88b6aa\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"ab95dd960d5bceae\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"608699583a09d379\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"c450275aef3bbe17\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"9babdfd2ae61021b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"133de03f882abdb3\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"ae786ddd484175e1\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"88397044fe0884b1\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"d7bc9a844dff9849\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"f84ed511f24e64d9\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"e86f7ef751e02d0c\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"6577c477b62ed20a\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"ee3662212e4f0404\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"1cc2cfe4abc02c51\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"d587c28d0f0eb06b\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"568978efe55608ba\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"b55735a12891acb1\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"9a357a9ffe703766\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f9b095f5b4136eca\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"984518462f83e8e2\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"caec72efb9078ab8\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"6d9e5fe4400dedd3\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"bd92ce252d1b6fcc\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"d6fcadb5145a46a4\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"1f65d8e5f767e4d7\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"bbec8ecef1a74f9a\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"b1913532da64a221\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"2672a9969e924be0\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"3e7237270bf6bb77\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"79a6fc58adf3d45e\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"b66584ab7b3cd6d9\",\"/knowledge-medium/src/plugins/alias/index.js\":\"ed5fe9c591377cdc\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"d6f27f29f0783559\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"3411b700742e59e9\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"14c6c9e4b3f3a235\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"a2533ecc393fc1f1\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"b398cb213c9791ab\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"3b43946790b5a633\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"3f2cfdfd2f670112\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"205a8c10fcc31c58\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"9196a8b2484fd563\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"9732e4eee21e5af8\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"d56914fc3653f965\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"e15fe49d0d4b1c66\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"2ede728709de7ac6\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"3cee1a98d3f956ff\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"dbc370dab66b2ab5\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"302b1391ca92591c\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"0d332007e011f448\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"5e40bacfbe6e5473\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"548c4476fbccbd72\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"a17207bd4299f63a\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"db0ca1955fff2607\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"76b259eb8af85250\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"24625719c6c387ce\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"331028df8f9636df\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"3e52a6a0a5990edd\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"9bde277b1009a5b2\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"089276d5bec4ab1f\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"85f92a84320722b2\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"ef9d68e4b83589f8\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"512b9baadeb9ee13\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"27e2cde05ba00056\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"b622323cb8b46192\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"a9f1ca97cdd9813c\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"8530d29bf5f42a66\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"94169740ecaf8e00\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"f947e5f815641700\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"8deb1e995b22111f\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"8e4c62af7c14cfc8\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"5417477ca352b3bb\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"f5df2f97393f710b\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"8c8a1203a775c597\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"bb283489be110e3d\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"1b28ddff51310c95\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"c5cd2425bb7c1c7b\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"a155f86446d5b5c4\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"8a2275a8c42c9ab5\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"562f6a82c31eb15b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"f328104d0f374f50\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"582959a59a14a5ce\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"e46259fc9210c366\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"71a02bc5cade2723\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"c1ec5637685bfc2a\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"adc30a691d05a501\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"8fd62f8a0db8061b\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"7aec0ab1ae432c41\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"6ac3c0f0cc89338e\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ee87a3fd11ef4c0f\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"8a92f22f6c081284\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"375ab4e458ca0b2e\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"87a061695bbd49a2\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"63c1d60c668c79ac\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"c3443a695c19a6e4\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"9400945542345f08\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"858ffa78e4d9e7d9\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"6b6b23dd857359e0\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"9633478951cd9a5a\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"5be3663dba951a55\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"e16c71b036fdc791\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"ffb5548a8ae0b0e6\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"78ad099d0c590dba\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"2fad889cfdc98454\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"417cff592a7dabdc\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0f4d5fee13fee05c\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"c8fefec94a2e6571\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"f13649f764f1b67d\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"ede13eaed983f185\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"1a13804098300559\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"f713bdf0cb4489fe\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"b2732788ba591a8d\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"4e66a3d1aed91297\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"e4c61a185639d710\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"d8d13670404d181d\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"1ec85fd29cfce9ec\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"1596671f181da345\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"33575dd1a84d2000\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"98191cd968049f87\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2d7a0ab540a89464\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"cb37a34cc5a38591\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"25272163f3726408\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"0a1d6c33d9ef6a52\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"b68854c836f48aeb\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"02f52e4c24e0191f\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"b0700440ffc1e256\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"d08bdb8cdf772b0d\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"bac632769da205db\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"ec7edab8ec014f9b\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"9cf0c0ae3bf149f3\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"9a14a7d205de1498\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"26cd2f4a0174e08a\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"7bbc6f3eaf71b9ef\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7d9a2bf341673082\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"b19a5bb312df99dc\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"6be309b78f46e988\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c8c387ac22f841f0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"345b55cee1fe5608\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"5434d01836c242e7\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"7a6151efdffccca0\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"26266e9afb1a59e4\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5dc6582bc5a460b8\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"fdb022a07efbd6be\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"0a58064965a9e8bc\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"014ed264d9b06fae\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"49289dcda51c467d\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"74385a11ce0ffaac\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"41446c044fef5e99\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6ee98b454e5757f9\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"ab9d207bfaa28e44\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"9ecf6a6a5f4833a4\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"41c4c04aa4efa305\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"15ae47b424e5d293\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"9964742bcf03d08d\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ecb725c337c3fd4d\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"869d81e7fbc6a10f\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"e4f6d368550e8e07\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"68cae4bc15fa4e04\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"4c489558193e76f5\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"fd3ad882c74283a2\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"2364d14cb6e5490b\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"445f272ad5f3db2a\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c2c0531bb377f58c\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"06284efb0eb7d33a\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"1c9a0e139a8b7788\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"c3dfffa39de51783\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"150b3ef535d2bf71\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"4473f546cfeb9d3d\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"5aac80f0f2c54493\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"917e1138c984745b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"4fe088758c9f87d6\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"806e71cc653d0c25\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"41e12c560fc24e27\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"dbb114770b05e09d\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"62c723f146c1343e\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"e72a3e478a826525\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"38156a89a38cb36a\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"9bc4d9ca3cae4e5c\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"3f4c4e488932fb49\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"f85dc35c42103e6d\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"e672526e2806bf15\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"350afa8641544ac1\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"f0b7a0dfe429e146\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"e1802a14e890e963\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"28262a94e8bd9023\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"1686b0a29bf58b27\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"d7dcb3d50c48856f\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"6ee03f2d7b9168d3\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"4054941480c927e0\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"feac7cdaa82583a0\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"6c98e3b4e90b7e70\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"7f7f79b4ac11bf73\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"ad3161ff26ff2a28\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"d33e68b8fe02ad05\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"9f9f4985ae9e2bf9\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"8415771beb96551c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"a5d81831c0a631b0\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"74dfb1f4d96cecb4\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"50c36e9db74e5921\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"616e5c353e3cfbc5\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"9dc219e3d53ddd10\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"35ab9e8c803464fa\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"bbbb497f668f9a08\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"c1ceb68c9f008e3a\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"933a59bc43a2a529\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"47e74ce6daa8916a\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"4f1022659dc08567\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"3ca2e25e455ca0ac\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"ee14ad4742ec21e1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"4ddc35f0d31109e9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"b2e04d2b23c399fd\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"61ea97f06c781c16\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"c48b03b4ef9158c9\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"5811b38453615d01\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"6a6c615a04cfeb4a\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"3ab2a1ebd607f1e9\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"3a511697e2e9fb41\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"f045a73cef82bba9\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"9fb50a1b2eca9cbd\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"267041f9e929ba47\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"2f62959dbbef0ae4\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"96c476b0d70e1a27\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"0ab2008600620042\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"2ffdeee527e9f8f5\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"b93b55d1df14ca61\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"8ec06608bb2d72ce\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"7b2d8dd60ba81ed0\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"a042584a0355ff95\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"6f9e06e075e2eecb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"d878e5eb8d84c115\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ad1b56d9933408a9\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"a923246725627b08\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"209062ef87f1b9df\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"ed1af308f1450681\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"16ff8190befb24d4\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"f5227d65dd701fe5\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"45ba23809bdbbefa\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"b00f3aa8442a03fb\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"3aae56bd1fe4119d\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"35d0e28bc99dc95b\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"fb0e4cd03960e74c\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"0c7a147c23b65918\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"c3d0847453b84435\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"5356d73944c3fdff\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"b69c92621dd125d0\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"b4dff16aaad8ca63\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"fde6ee5734130c3c\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"d50dd0a8de5e4d92\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"dc9e97414e7af458\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"d2e36ba4bba1e386\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"f8e97a32a1bdbf0e\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"9c1e2d4bd9c93070\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"209b837055d98f3d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"721e7e223ec5341d\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"dfe74892b911ab91\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"d661c3f700ba1465\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"714fc6d5b0083715\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"641e1804c9d96161\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"a193627d8bcdc104\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"499fbea7b8ee1931\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"3287c5e89860c27f\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"b0d872a6246178c9\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"f814bf0828c5aef6\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"34fe2f4989ad5729\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"a262cc65803aec6b\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"7e62a19e75141ccf\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"e7b99454c1f8287e\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"27ef17a0b7c53548\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"69b2ba5a6b6dcb1e\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"2b6fac596edd4a35\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"889128707cee70dc\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"6336194801c3e03b\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"3f46ea028940d5c4\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"37f9b64bfe00de28\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"9c93f59dcb64adb2\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"f3c942668cc0b89b\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"1d08c2d7dfa91b6c\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"bf86dc67b3a64380\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"c3adec9512971ebe\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"5f0d57e2b8a92ccc\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"90e78bd72382f37c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"3eb6e9b39cca39a0\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"ff5e89cdffcf454d\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"318111847fac7667\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"7e6b765b7d44dc00\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"8c2e6199dfbe7335\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"fe919f1b48374102\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e02cec9de7b45fe0\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"2753140e55fea1b3\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"907b679c900a4b49\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7f8cc9c7d36f8a58\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"302d8db3208bca4a\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"86d8564d53b31656\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"6c236f2ac95beba1\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"e912ae6e77178209\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"ced24d107d8eb18b\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"4360d97ebb7ec7fa\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"cf664ed35643d186\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"230b3175ba62a4ee\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"25cac0e182f14cbd\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"63460aa67c0e4943\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"694ce220ecd90882\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"03a90efd260c6302\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"5af5350e6903b496\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"aba54d539f28eb74\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"bcb95b60c87ac0c9\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"f1ecaff834192654\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"28b7064615340588\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"db37994cd3bd83fc\",\"/knowledge-medium/src/plugins/geo/index.js\":\"3fbf029a6bd6fc26\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"e9793af44ef7ffbf\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"55ac4fe93a9096b8\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"289131efed3ef0f6\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"8b9ab0c16573edce\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"911220949952fe62\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"3e0147b6a08834bf\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"0541a29eb76e56b5\",\"/knowledge-medium/src/plugins/geo/query.js\":\"aace67aa135f1293\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"f5297501543d822e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"f00214e73996264f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"0063b6874a3f8758\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"1e7655deb0cfbc53\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"cf8fd075d877448c\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"e7efb8555c163463\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"50e09e036ee214f5\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"c7d5e7fb808fffed\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"0301e262679e2c3b\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"1bb5f67f50891278\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"bb8c6b589fa2e96e\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"281ce1ad5ab90400\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b30e35b80e332ee0\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"60c9566600ea4143\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"4bfdd537b41db86f\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"aa69f49140c4ebce\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"1c1f28c09a3af956\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"c0e97c29f1aa0470\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"fd3f053c1681618c\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"7852028d9901a706\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"5f6119103c38d215\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"fabc2b5701b6c8b9\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"3eda1a0901acf8a4\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"0cf8deb74f6fc28e\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"e7e92b71927b3fe1\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"d1cef3956b62d98e\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"75ce61f41fe74178\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"1a29d4d2951b177b\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"9052e1bca10860a4\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"6c3f13727a1dde31\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"04e94574e911d2d3\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"9f355703724f388c\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"9b6c0cf38c58b58e\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4ddd40bb735c243c\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"088f887902f00e66\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"4c9ebafedebbdfce\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"13cf01caace8e1ca\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"216bb48ae32ec809\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"78e37d0bd89b78bd\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"e20dba983e74e6af\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"6b0ff4e4358bb21c\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"84a055c5513e66ec\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"0fa38feb875e1fcc\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"41375b39bea9b532\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"b9de18a1eb384cfb\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"4837f7a4d7f6b61a\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"25d86fa9c66b13b1\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"60aa57d246ac0fc2\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"803a06114acc4f0b\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"4b13080617083ba2\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"8b3770cefc59ebb9\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"2fe450d932e4fed4\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"b73fb8556fb4cb94\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"ed30afd942f94ec6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"3ff13a89a1c3ec94\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"13225cfb19f0903e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"7f9b1eb42791d7e4\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"76c23ca9f2c4e391\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"5677edd89b29b4a4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f9a9932147739c7b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"a8ee8d69ebfdc541\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d7660d365e8cac7a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"cd243553b54476fb\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"16b9764e5fe05e7b\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"cefbb1fe6f054a36\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"9ca27a99bd7996fc\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"a3af816128e3a795\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"92e0c26ae01b0d9f\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"e847d51845f257a2\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"e7c4a1a4ee8e0461\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"bf66d39a20747571\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"084d32844e90095a\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"5433f0b4a16e7f54\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"df62261ac8b2f7bf\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"f8bb9f50c5a9d96f\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"1bd763b8bc920781\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"ebaedb01851a04d1\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"096aec2aae2f8475\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"b29cced70c9ca7d1\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"2681d8ca56349f45\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"988678b3e483e631\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"cb15552da95c389f\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"2573acc30e258ce8\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b5b9c1969883abbf\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"abfb8a22d6ca8f25\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"d94bb79e96243aea\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"f09a4ddba11b6595\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"8b599ff9c0ef33db\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"152161040bf504c1\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"70c77e9dbc0c8997\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"788911ac46ccfae2\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"499bb1af6a356ae5\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"96ff8ca0173b1640\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"a2ebceccf46e1abd\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"f0f57e0589f39b9e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"4f76d93dd0d36a30\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"d46433cf9d9cf200\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"252e278951073b04\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"f3205a4eca7fb225\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"c1165adee0ccd6ec\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"dfe3013a11056142\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"315f69774a5f24c6\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"07ae0540e158eee8\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"4f5b458a9b5c5c9c\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"321d3016e2b4b2b8\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"56d7ed8859cf5189\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"29c81a7f8a24fd36\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"57feeb3e885045b1\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"5c4c1015679f05c5\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"19025fd10d56e258\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"a364ad2653f7cda7\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"0749aff4c43024c3\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"33b5e695f62235c9\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"34d94fb5236b1e4d\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"6492643ea2ebdaa4\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"1c207f2eae3b09b4\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"69d17b2e4a2a89d4\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"3c082a5a3ebaf730\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"9a396b2e47ebf3c9\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"b3d808976af679ee\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6aad2c02d09813f5\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"08a3ec0cafde8905\",\"/knowledge-medium/src/plugins/recents/index.js\":\"9e87031209a25f8a\",\"/knowledge-medium/src/plugins/recents/target.js\":\"f388edeedbec341f\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"9bf02f3126f63fa1\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"11807afbca8d4ced\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"40283847edb13416\",\"/knowledge-medium/src/plugins/references/index.js\":\"f20edd54df6ee11a\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"3ba44cc84688c5f9\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"15ddc6c6415d06fa\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"ce6435fb6806c698\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"05b36246c0c06075\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"7bdb192a76f646d9\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"0fc683cb9b37cc10\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"f99094926d76d286\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"6823ae24424a4db6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"28e954c4b5635a71\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"3643da131d6c585a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e53f32414f079e0a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"6a519d089c8a9e33\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"2aa3660f106bb31c\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"97e34d5047630c7d\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"51a4bdd4f0a08897\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"e4db94075aac6cbb\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"b598930f7bc39a5d\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"1ffaa439f661b8aa\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"3aada387b8248ccc\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"1565d86565556b54\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"853a703c53b8f1fe\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"5892ce0bc8217525\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"5a3d9b352d72835c\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"d1c75dc2d978c7fb\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"b74ccefa3ce95498\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"d21f37f20ae06c9c\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"4808c2885aa876c9\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"ba61539962b7bd67\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"71c3b30e6cfad5f6\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"53106a87c63316c2\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"78f29ccf3b9d2bf6\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"10a268f681243dc1\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"cd67e7255625b1ac\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"524d1671a3c359d9\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"208e9193568a64a4\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"18e033ae59be342f\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"1bc76da201d8b9fd\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"fdf59ccf75c1f78f\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"3f6a9c24bc881433\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"8ccf9b304c44ce27\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"c77d6688a5c62fe1\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"868361ee31b1c388\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"b60f6d06752305df\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"1ac780b79015ab89\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"1a531fff12d67a93\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"1811819ab88dd6a5\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"aba29e40a50ca9e4\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"079924479ebf24d2\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"37f9d3de849cd944\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"c7881d60a04c49b1\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"674747eead9905f7\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"373f16297f245c4c\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"719fd7e45c3189e4\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"5663d4b59f9bcd56\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"29881c5bc41d74dd\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"7e9c7b363290c0c4\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"95c6c0e844685a96\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"16e1aeeefd3fcc8b\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"2e6dde33e93e8d65\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"7e8819f8464c9739\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"081f5e618f11d289\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"c212563d6c3a9d2f\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"06d8b42c0efc6dd4\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"49d75b4683de3e70\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"96a8c6731a5e452d\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"11ac305233dd5bd3\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"5dc0d65852dc4bcd\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"a8d6202186422f27\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"e57798bc124a571a\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c49eb9fb71b822aa\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b41a0f27bbc842aa\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"d06651b373e99d30\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"edeb5ff32935ac7b\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4e4d306f21b77764\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"6dd4b2ee0e60deb0\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"12a7ab3869c833bf\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"7ad902c142c563ff\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"790f590cac838331\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"d836e61bb61f7758\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"ee56e3d08b75554c\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"cda021c36eadbcca\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"1e8fd89194fe1469\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"32396e45793cc431\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"17b543085c1e59ed\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"3d37c9821edb6912\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"15abd4c067279715\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"41dc8971bc2a6aa9\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"062544c3e1bd74d8\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"df25e9c3b5bb70e5\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"bf78651e6d44a319\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"18c2dcaed61c61fb\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"36ab0a4b1a193d17\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"c4b35e6d68fe6614\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"e65482e4ab5ca83c\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"f67ef026e51f774e\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"5f05b73e168ae27b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a265e9f11d88dec6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"839fafcc6e16bc60\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"538cff591584cbcb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"a9e7b4a58c3a469f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"78ff7318181ce154\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"71e3ef78319a44cc\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ce36314bfc95173e\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"1ccc03aee6eeb1c7\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"c268d04ba384e3d3\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"f01788b9d19169e1\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"cde4ec4d090e6198\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"6159b2b69c244363\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"92d55b57d0e31598\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"37a97c26af507fbe\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"9f19990c86b8274e\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"aacf0ba22533c07a\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"b7b67ae9bf94baed\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"a75945bd32be03c2\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"7635de1e207168d0\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"1181df4f860188c7\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"62e24c89e9239242\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"b5ba326c1d3b33ef\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"99be680e73dca07a\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"4f3f1238e744cbba\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"efa43fcbed66dae4\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"781b9462ef81db58\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"e975bf9a3f9fa13e\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"cc743a8c9da4471a\",\"/knowledge-medium/src/plugins/tables/index.js\":\"dfb7b9cd129325a8\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"b6ae1afc2697bb9c\",\"/knowledge-medium/src/plugins/tables/model.js\":\"9a17e5a5a6879828\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"2a4a8ef375cc838a\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"159fa364fca28187\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"91d840d64ec1c114\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"7a1c0eb19879ad02\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"4b5c2427e827947e\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"0845dd0f024d680a\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"436b1e940da17d61\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"c0ac366868d4b453\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"70d6bb08af3ec7db\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"0e9922af31a5f594\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"9d4f8d65ee591095\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"aa74cde853969d48\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"173d6e7e827200a0\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"1b4ae04a496008f9\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"493174b305c67872\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"21ecd402e141b68e\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"ee961c2055489b79\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"d2f3f1ffb4e33439\",\"/knowledge-medium/src/plugins/todo/index.js\":\"8c5256d7a67345f1\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"bce4793b0eef30d4\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"d13ecf9a3dc6d2e9\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"4d7920cd119af460\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"dc5c5db4a7cd7bab\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"3404f709418261ab\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"124fc534c9f22033\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"98dd825faac247d3\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"dba2b839f292b90d\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"9b973b472e8e2d58\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"ad4f76ed4682bfec\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"0cbe29b951de253c\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"2b184c17851ac0be\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"773f4bef73151099\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"43374b3d666594db\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"a32d77d16af458c0\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"524093cbc88a8720\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"d7a38469dbcb9710\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"02d551b7808fd5e9\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"8b8a813c38d8caa3\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"723578781bb948fa\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"8e8342831379eb7f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"37e2a4f3113df9b3\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"41e3f83569c797d3\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"60f931f7df1e5e9a\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"14dc7296e0e088af\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"f7a84a116327d6d6\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"06e02be42514ffe3\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"b25171c02162f455\",\"/knowledge-medium/src/registerServiceWorker.js\":\"56ab1f4b0e839c25\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"06c6a8f603ad96cb\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"98153cda16d79937\",\"/knowledge-medium/src/services/authStorage.js\":\"783115209f48dcd2\",\"/knowledge-medium/src/services/powersync.js\":\"85a654aa1b3049f2\",\"/knowledge-medium/src/services/supabase.js\":\"9d1833aaebea3871\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"691a7dea9198dd82\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"c5f5d39ae31caade\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"8ff78ecabee61cba\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"6acf967fd1a51e42\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"69a04e223d4c6475\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"1b5aa7a1a2b72c15\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"1c06cee808797bb4\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"11c1012ac25f60d5\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"855abcfe71b227f1\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"3c0586831b38c2a7\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"1a59f38af968cd96\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"b0bd157aaea3b5c8\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"02f522b3ec391809\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"255db81bf319f69b\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"fc9a566848e8b8e4\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"005cad03ae073afb\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"f24b4fe320a7c6a0\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"42a64424359ae186\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"54f01ca4ef87e637\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"93e1762a87bf499a\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"da17a2f0604fa500\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"14be27194e7cd594\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"5b1179df29b4d9ac\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"8fde18b06d10760f\",\"/knowledge-medium/src/shortcuts/types.js\":\"2409587c9b06dcb1\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"8ac7ed475c81ff47\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"8a8eadfa57c0d3f4\",\"/knowledge-medium/src/shortcuts/utils.js\":\"0147f2564d01f33b\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"81ff61b56f3e6572\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"bedd7ef3108755b7\",\"/knowledge-medium/src/sync/byteTransform.js\":\"571e69715325bfc4\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"87ff4591882cfb59\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"1ed9cf2beca9ed29\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"42a66ff98b897ae0\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"188af2266a89d612\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"3344f93df8aaa12f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"af5de607e7a12d66\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"b618cca0b29c3144\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"dedc5c805a69bf49\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"ca025e758b32aa9a\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"7f7fc2e6a74d4c43\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"9fa921acc99236d7\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"9ffbda52b1b23c26\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"577743381f5ca8b8\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"f8fe8cbc89c76f16\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"22da78ae1e939e75\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"9f368da6ae45e115\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"f846b99b10ceab75\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"0dc9b142d1c756e2\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"ee3e42eadec0377a\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"70995f045ce9f16c\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"5aae6a6ab4977dc8\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"c751876dfe3e1bab\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"639b97c120138fe5\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"735a4fa2e695f5c5\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"56efd39f2f45a1d3\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"6f5f17c8e80458a4\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"86a1280e3c809db6\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"c3c7640bcbda4941\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"ee305412e181a1ad\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"1be3b010ac2a117d\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"9ab3e930aa24a12f\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"8d972b62456e682c\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"f3c64e21df5576e6\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"9c8d8a7e01d80bdc\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"848ded50eff2d920\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"476d502eab9be6bc\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"bc23bc8ab1f4469f\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"5c019684483ba2ba\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"9f76ab4221fe2260\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"45a3b5a1f9c8558d\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"d7c050c1341c948f\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"50e2673bc1b8178b\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"c022466c0118d9ea\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"7e8499e6daa0319d\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"41e1fbc84185e2d1\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"2f10ce102ae84184\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"ba1c18f6c7150125\",\"/knowledge-medium/src/sync/transform.js\":\"9cadf03a98930c76\",\"/knowledge-medium/src/themeBootDefaults.js\":\"65b42fe92fb8db0b\",\"/knowledge-medium/src/types.js\":\"cbd00978a86f9361\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"649cf9b5af235c12\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"86f6d00cbdaad667\",\"/knowledge-medium/src/utils/array.js\":\"816b6c74f118f550\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"4cbd729a68658b6a\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"9d8b368743b279fe\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"16bcede080a91c9c\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"7d1b9565a3dac74b\",\"/knowledge-medium/src/utils/callbackSet.js\":\"18775349b5c5b4c0\",\"/knowledge-medium/src/utils/clientId.js\":\"4513f0f1dc40941a\",\"/knowledge-medium/src/utils/codemirror.js\":\"f874a54826d07ddd\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"123701f526bd153a\",\"/knowledge-medium/src/utils/copy.js\":\"a434f1c3ed937a8c\",\"/knowledge-medium/src/utils/dailyPage.js\":\"f11598ac612e24c7\",\"/knowledge-medium/src/utils/dbForensics.js\":\"9f769942da43cb69\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"2ac169f917f4fad4\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"317702942e121011\",\"/knowledge-medium/src/utils/dialogs.js\":\"4ae6512850fdc62e\",\"/knowledge-medium/src/utils/dom.js\":\"c6cd7737eb68ef72\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"553488825b56c167\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"c5728d6d7074ebdd\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"dd665a3d15d028de\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"1ba19f5673ced978\",\"/knowledge-medium/src/utils/flipSlide.js\":\"941537fc8509b490\",\"/knowledge-medium/src/utils/fnv1a.js\":\"c3874956d7747f24\",\"/knowledge-medium/src/utils/formatBytes.js\":\"d14bb617958e7d51\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"e94db955902f1622\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"ac10296ec0f949b8\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"be7a49a01d01af43\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"136a7250790a23ab\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"973ecd350f20a7b6\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"52c82d984cd9b34e\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"2d52e56ec6348c9e\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"61673e4e69100ab4\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"b72169e063865970\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"031550e4836ff3fd\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"a2ce2c97cd80e224\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"224001f72f2cdf1e\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"38ea6c4d515dd101\",\"/knowledge-medium/src/utils/markdownParser.js\":\"d717c4fd87091fcf\",\"/knowledge-medium/src/utils/memoize.js\":\"1b6f2601d87d18af\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"dab46e504d9311a9\",\"/knowledge-medium/src/utils/nameList.js\":\"2e1076c1f7537809\",\"/knowledge-medium/src/utils/navigation.js\":\"af5991ff2af9bd93\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"db22ddde26befb77\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"d9ae10edacce187e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"ef2ac53bbced1592\",\"/knowledge-medium/src/utils/panelHistory.js\":\"fb19bd2e89819810\",\"/knowledge-medium/src/utils/panelLanes.js\":\"84eb6eb22a41fe27\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"7c1a0a88366e5213\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"643307a11a7793b6\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"383b75f0588ded3d\",\"/knowledge-medium/src/utils/platform.js\":\"2f0c7731a27b5862\",\"/knowledge-medium/src/utils/pluralize.js\":\"6db55370a2a773ef\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"801eb35295a8746e\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"55e570e816a1a82e\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"df9e9c7d97b74a0d\",\"/knowledge-medium/src/utils/react.js\":\"39e0ed7edb68bc0f\",\"/knowledge-medium/src/utils/relativeDate.js\":\"0a00273a7141c88e\",\"/knowledge-medium/src/utils/relativeTime.js\":\"cb00c178f966655a\",\"/knowledge-medium/src/utils/renderScope.js\":\"365a464befc68be6\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"a23f972ef9fbbd77\",\"/knowledge-medium/src/utils/routing.js\":\"a4fee5127000b78f\",\"/knowledge-medium/src/utils/safeMode.js\":\"7ed2cff24c2e3dae\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"498f3cea1a819767\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"acde374f72f046b7\",\"/knowledge-medium/src/utils/selection.js\":\"3c893640f68f5ee2\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"8a1f6f33c293383d\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"95e8991f858e1195\",\"/knowledge-medium/src/utils/state.js\":\"aa9a0447bd802002\",\"/knowledge-medium/src/utils/string.js\":\"89d24d642c6ed453\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"b6a1b72d3a0b356c\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"37446584ea0c51b2\",\"/knowledge-medium/src/utils/toast.js\":\"7e61bb445cea1ff8\",\"/knowledge-medium/src/utils/toggleStore.js\":\"7bafac9b45c5565c\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"a3acace70cc15b88\",\"/knowledge-medium/src/utils/userActivity.js\":\"7d80da53dd313674\",\"/knowledge-medium/src/utils/viewTransition.js\":\"bf8bf2acf42c7b5a\",\"/knowledge-medium/src/utils/viewport.js\":\"eeb0405e4b3c5a17\",\"/knowledge-medium/src/utils/webLock.js\":\"8bd8f14447806232\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"665cff439eac32e3\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"82b1834e73dd70fb\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"1707f2831f409c8c\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"7db324381ab9ca4f\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"eed596bde75c73ce\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"111e4cf0234b07c7\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"168b7f8ff38ca4e9\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"5e32413cbbed67e1\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"2748657a5d90d39d\",\"/knowledge-medium/src/vendor/react-dom.js\":\"235bfa1787950a0e\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"bd589576f2e82c99\",\"/knowledge-medium/src/vendor/react.js\":\"211b9922bd6f5c24\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

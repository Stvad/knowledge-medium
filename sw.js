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
		buildId: "305dd8d00d05-741e3183",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"a731b922787c95bd\",\"/knowledge-medium/index.html\":\"a731b922787c95bd\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-CmEAmKMV.js\":\"0f55730c67881ce7\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"830f350b6076e076\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BPpY2Jcp.js\":\"81b82f0722b56fec\",\"/knowledge-medium/chunks/FacadeVFS-CxrCKeFp.js\":\"7e3693657f8dbb6b\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CuU0FiWH.js\":\"3279fdd3a8244165\",\"/knowledge-medium/chunks/MemoryVFS-Bp8FXWTN.js\":\"014df05583cefa5f\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CDYjG1Ud.js\":\"176ae0c95b20f7a3\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BbA5Lv69.js\":\"7b8a65b39b814133\",\"/knowledge-medium/chunks/Preview-Bh-xfQpq.js\":\"3af7801ad9517f04\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B8PynRkg.js\":\"ad7891105de5c304\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-DcgjsWm5.js\":\"9ba21d426d905dad\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-CjkWK2xk.js\":\"ffedf4baede55ab7\",\"/knowledge-medium/chunks/freezeExtensionImports-BB_Vx7j1.js\":\"bdb65e93bc74b9b4\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BeBxrVZw.js\":\"bc477944a2d17d6e\",\"/knowledge-medium/chunks/react-CEBI6m0z.js\":\"15aae379ee6102b6\",\"/knowledge-medium/chunks/react-CH0jo3eS.js\":\"a2a1a19007e0395c\",\"/knowledge-medium/chunks/react-CNC_cG-Q.js\":\"e170de82f1b4652e\",\"/knowledge-medium/chunks/react-CUJTCHHW.js\":\"3cbf2613258191d2\",\"/knowledge-medium/chunks/react-DNtBAVfL.js\":\"80adc0b07f8be61f\",\"/knowledge-medium/chunks/react-DZIpP_SP.js\":\"12c8a63679e54a65\",\"/knowledge-medium/chunks/react-DnKL1zWN.js\":\"43e4b27a03b19e9f\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Ci2qUFRR.js\":\"c2c8a1107755e77d\",\"/knowledge-medium/chunks/react-dom-server.browser.production-DtKzHRPE.js\":\"245215ccb6384130\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DFNnw9yU.js\":\"65148376886b8d84\",\"/knowledge-medium/chunks/server.browser-CVY34Hih.js\":\"92dabda18481a353\",\"/knowledge-medium/chunks/textarea-B13W6gP-.js\":\"c70b17e6e0852330\",\"/knowledge-medium/chunks/ui-RlCJhqXK.js\":\"005756d75b299301\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"9d9911f370fe5469\",\"/knowledge-medium/src/appUpdate.js\":\"506350380af635da\",\"/knowledge-medium/src/appVersion.js\":\"3fffc4d232bc379f\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"1c1a5b2275a374f5\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"279502619d4c49ff\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"aac1894005e35168\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"4092e944448ee85b\",\"/knowledge-medium/src/components/BlockComponent.js\":\"012b6a7a0889825e\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"1b8f0a1cbd31d3ef\",\"/knowledge-medium/src/components/BlockEditor.js\":\"bfae3fb6e41f5b66\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"45178a0644f109da\",\"/knowledge-medium/src/components/BlockProperties.js\":\"59e924f1fefa27a8\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"de689c095a68ab4d\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"c49583c7c18d4c6f\",\"/knowledge-medium/src/components/DividerHandle.js\":\"f46e842271985141\",\"/knowledge-medium/src/components/DraftEditor.js\":\"77331f3a136df6a0\",\"/knowledge-medium/src/components/GutterPill.js\":\"5ed2d1b49431bc37\",\"/knowledge-medium/src/components/Header.js\":\"e81afac6f80d300c\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"8e45f19ed26b57da\",\"/knowledge-medium/src/components/Login.js\":\"4f3ac26ee6702779\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"a7d13afee4f2d2f9\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"4d4f07885dd1bfcf\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"e1a656da8c649cd7\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"976e0f30aedb30d8\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"9c3aee531994ff84\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"7cee05f5e30e6eb4\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"c601bbc39de8da54\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"86db381a6d32f3a6\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"00b4e43422f7e77a\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"8097b659d2b33d93\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"03b9167de0c6d658\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"cf8657dfbd745658\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"4c095178cc38cce0\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"c21d96362be50147\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"ca2cd4d659c89e04\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"0012edc3483a2398\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"da8f6919b664464e\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"4ddb76a77604fe90\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"da2ccaaf6f7942ee\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"7b89cadd02fd091e\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"c71cd02f16fb3b43\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"b35a81aaea17775b\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"13b2cee8c4e362ce\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"ab68611897cae710\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"560ee2dc2f646610\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"047c657b922a1739\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"4a30ac7c1b285da5\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"9fa12f778a0f6665\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"4ffbdbe88d27f529\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"8628241f388bd4b7\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"b48184b08b70d82c\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"0c1cf5a2108bb6f3\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"7907f8520f8c354a\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"81122ecd70080896\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"cd82ed0a05896013\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"0d7f83271cf0610d\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"b7046054ac049a1a\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"04f1ff2309074dc8\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"35c3b7f4fe05d053\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"f087c009db7ffeb4\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"a1c1363e7661893a\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"8d04882bb0a6056d\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"62ff22c0330b54d5\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"63c442d85a95401d\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"7b15c1a6375966a4\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"00bef82ccde65d84\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"9830e7f48f6e59b5\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"57b5769425e2ae30\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"585a26819aa12e86\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"a263c9024cdec44a\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"89e9eeb95192f5ae\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"e51e6da3e415a2bf\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"87d855cd6e3221ba\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"b368b4e735c2e1d1\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"006580a56ebdd7bc\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"8a42317c87e4a15d\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"c2ac03fc800b7aed\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"17156eea60f5b1d7\",\"/knowledge-medium/src/components/ui/button.js\":\"e1c40f9a9e4e4203\",\"/knowledge-medium/src/components/ui/card.js\":\"6d180fb5bb701d8d\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"feb50b74f92a7543\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"23e8a733091eca07\",\"/knowledge-medium/src/components/ui/command.js\":\"3ae6774680270928\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"1d64709b4fe8fd00\",\"/knowledge-medium/src/components/ui/dialog.js\":\"2192a274af444f7c\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"7f2fe2a8f2377e16\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"325d26a6372168e5\",\"/knowledge-medium/src/components/ui/index.js\":\"2169ecddc7602655\",\"/knowledge-medium/src/components/ui/input.js\":\"7cb300ef91ae4e54\",\"/knowledge-medium/src/components/ui/kbd.js\":\"9158b9bedad36d19\",\"/knowledge-medium/src/components/ui/label.js\":\"306e125594c5e6cb\",\"/knowledge-medium/src/components/ui/textarea.js\":\"8ae03a14f26636df\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"0c087863b7dfe80b\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"215ba948d4e6ed9c\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"78cbb93cc61f78c5\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"512285cf3f08e4ff\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"eb0bd9e8c6aa94d3\",\"/knowledge-medium/src/components/util/error.js\":\"5fdad720af4ae7ea\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"689e227234a02c7c\",\"/knowledge-medium/src/components/util/suspense.js\":\"9a5fc80d070f412b\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"1e8f7f0b099fa95a\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"487dc2d32d985781\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"aa1045f6524b3caa\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"5d6b57e3003383d1\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"0267ec77c25d801a\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"eff4ef32f8373440\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"001de64ed1b3cb0b\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"d14b464b4570935b\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"e3ad50a254077b43\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"beb8697beaaf156d\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"6e033b33bb2cdd56\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"9b7088f99c242224\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"8e3776aa3cef9608\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"485504448b0d2dd8\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"2a18e78768ea78d5\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"950ca57e9223d521\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"1572cbe3f1ad88ab\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"26200845556abf03\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"827e0f26c46bfe87\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"a4b983f7683a6fae\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"4a0f07309e3ec71c\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"ed14a15a4cd12993\",\"/knowledge-medium/src/context/block.js\":\"89da3b7742608017\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"34e0552121c53e2d\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"a2e15abcb309d173\",\"/knowledge-medium/src/context/repo.js\":\"cbe21ae9c5c6a6fc\",\"/knowledge-medium/src/data/aliasClaim.js\":\"65ec2e5bd97fe3f3\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"cc84dafd6c6f3548\",\"/knowledge-medium/src/data/api/blockData.js\":\"ca80678a390a72bb\",\"/knowledge-medium/src/data/api/blockType.js\":\"95ae32f954f001f1\",\"/knowledge-medium/src/data/api/changeScope.js\":\"9d5b60322741f45b\",\"/knowledge-medium/src/data/api/codecs.js\":\"b256ce0b3f0bf701\",\"/knowledge-medium/src/data/api/derivedData.js\":\"24c0bfbd11d6d71e\",\"/knowledge-medium/src/data/api/errors.js\":\"3d7aae1eaf1e29ba\",\"/knowledge-medium/src/data/api/events.js\":\"26d63915a111e220\",\"/knowledge-medium/src/data/api/handle.js\":\"1d9a251c3c5c90eb\",\"/knowledge-medium/src/data/api/index.js\":\"d40327c908dd2240\",\"/knowledge-medium/src/data/api/mutator.js\":\"40bf2563af87baf9\",\"/knowledge-medium/src/data/api/processor.js\":\"0015b8beecea293a\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"9a63d0ecccc8871f\",\"/knowledge-medium/src/data/api/query.js\":\"870f5af4b335a0ae\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"b3f4ff9f763908ac\",\"/knowledge-medium/src/data/api/schema.js\":\"1d9a251c3c5c90eb\",\"/knowledge-medium/src/data/api/tx.js\":\"1d9a251c3c5c90eb\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"5271a094889a3028\",\"/knowledge-medium/src/data/api/user.js\":\"4a7661db24aca4c4\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"2c9d5517086673ee\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"f69bd7aa516b5da4\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"81eacb36ed8c6550\",\"/knowledge-medium/src/data/block.js\":\"6bd88c53b313f11f\",\"/knowledge-medium/src/data/blockCache.js\":\"76c4d60f6dd73d32\",\"/knowledge-medium/src/data/blockId.js\":\"12bd918361a9e7a6\",\"/knowledge-medium/src/data/blockLiveness.js\":\"dde8eab9826665d6\",\"/knowledge-medium/src/data/blockMerge.js\":\"9f19086a41610deb\",\"/knowledge-medium/src/data/blockSchema.js\":\"563b3986e7585ed3\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"416dcd3d90485077\",\"/knowledge-medium/src/data/blockTypes.js\":\"c3dad804d1d25034\",\"/knowledge-medium/src/data/childrenView.js\":\"1678296f3ad45f6b\",\"/knowledge-medium/src/data/clientContext.js\":\"8365dba6818ee54a\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d6a1b196c8d8a0c5\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"66729735e6943072\",\"/knowledge-medium/src/data/derivedIds.js\":\"8ef9a4abaeae61b6\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"efd043420225eae9\",\"/knowledge-medium/src/data/facetBridge.js\":\"286be1829d7988ef\",\"/knowledge-medium/src/data/facets.js\":\"934c796c3b919c63\",\"/knowledge-medium/src/data/globalState.js\":\"0ae7beea08efa116\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"7a70c087c7dfc3e7\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"8d4939d963f34dd5\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"2c6edc60bdb8ca01\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"0ec1e922a19e1e28\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"aa923669b8feb94b\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"ba2f9d6724f8e183\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"74ec9f21a2ad2686\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"cc5ae353aead2f17\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"ca8d728f7479e205\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"ce02271d1a9390c2\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"75a6cba5065a78c0\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"d0c0672e054c56c2\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"474c4682d56a81f3\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"34c3561b61bf878b\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"43fb7575fb7127af\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"0e5b10f2184d7d69\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"77995a0a44d07d3f\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"e79e8cec81095d84\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"5051dbb3c10d394d\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"86728afb49f7ae0c\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"72b2530bb029abd2\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"c4eba8b08f5c5042\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"c0c8e40c7a33da11\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"9d5a9c005559e09d\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"7289991bed3933e0\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"e28d212dc36795fb\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"bf798e92412a5efc\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"96c3af8e6ef72e3f\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"dde434d4974ec8df\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"def82e016f9e0e64\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"ceb3bc1356c7307f\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"ec268ac166b9cfa1\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"2eefe22e169bf122\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"6208de0e0145d6d7\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"f16d55a23af94d3e\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"9901a4cc4c01aaa6\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"ec320b1da6ceff27\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"2b7310691ed84683\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"97861e0b77658145\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"6e9338d95790a65b\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4f2e3644acd7b6c8\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"c7638ffdef6019a7\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"fffbd6deab77585a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"937596980e0bd6b8\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"a269ad39cc33f729\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"165c541c15757b37\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"baa478fcf88eef68\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"2d4d64275eeeefb7\",\"/knowledge-medium/src/data/invalidation.js\":\"1cf824addfba980b\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"b3e18a5db76a07ba\",\"/knowledge-medium/src/data/kernelPage.js\":\"2ac63af8c2cdd753\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"6de12346356a82bd\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"0b03622108b1a2d9\",\"/knowledge-medium/src/data/localDbStorage.js\":\"d4fbdaf5efa12e47\",\"/knowledge-medium/src/data/localDbVfs.js\":\"2a2908262a9a4c3f\",\"/knowledge-medium/src/data/localSchema.js\":\"1b30f5cfc6f4cfcf\",\"/knowledge-medium/src/data/maintenance.js\":\"b435b248a826e348\",\"/knowledge-medium/src/data/mergeProperties.js\":\"2b3a72256e6317d2\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"e1f736f1464d0344\",\"/knowledge-medium/src/data/migrationsPage.js\":\"0ab4b208af1bf949\",\"/knowledge-medium/src/data/mutators.js\":\"adc5dcddac52c814\",\"/knowledge-medium/src/data/orderKey.js\":\"9849c981ee17fa19\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"0cb2eff717e8a40c\",\"/knowledge-medium/src/data/outlineSurface.js\":\"278b4984318a2282\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"115fa3799005187a\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"5fe9fe7d19287d28\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"77c6849552dc73d1\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"58e7d6aab57a25be\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"5c49b8d824c42c20\",\"/knowledge-medium/src/data/properties.js\":\"f7aaad93b121028b\",\"/knowledge-medium/src/data/propertiesPage.js\":\"7a12d15c11161811\",\"/knowledge-medium/src/data/propertyChildren.js\":\"5488f26ea396d871\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"2f843ba5cc623883\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"7cb14ba0b132c60a\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"710e9319618fd528\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"2e6049ea7044f78a\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"db551c79f530f32b\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"bd1f2a449f739c7d\",\"/knowledge-medium/src/data/propertySeeds.js\":\"508bc1a0358da44e\",\"/knowledge-medium/src/data/recentsPage.js\":\"a977278919cb3820\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"3dbe133b4b8808d7\",\"/knowledge-medium/src/data/referenceBlock.js\":\"a8e5d8157e2fdb8c\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"4e3b35393848b476\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"0a96acfe65ef7c8a\",\"/knowledge-medium/src/data/repo.js\":\"7edd527ce817ec8e\",\"/knowledge-medium/src/data/repoProvider.js\":\"b651c967aa653f51\",\"/knowledge-medium/src/data/rowProperty.js\":\"45182066f5387edf\",\"/knowledge-medium/src/data/searchFilter.js\":\"e638a8ce6daf4194\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"fa9878434950778d\",\"/knowledge-medium/src/data/stateBlocks.js\":\"2105b769785185db\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"9915e3f3dec6bde6\",\"/knowledge-medium/src/data/structuralInsert.js\":\"ed2eacc78520a1ab\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"b8f294241398d37b\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"ea33d9fb1f7d3056\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"50b25d29c3af51ad\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"b41435e23229f63a\",\"/knowledge-medium/src/data/targets.js\":\"42d8e8f772358331\",\"/knowledge-medium/src/data/typeColors.js\":\"d451d14a534edcd8\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"4073fff7af6e7b6b\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"d2510cad99749bc9\",\"/knowledge-medium/src/data/typeExtraction.js\":\"735d67b9ec414e4e\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"f2d67f86a68b04f1\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"538716ba7d2bb5f9\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b9cf29a29d038060\",\"/knowledge-medium/src/data/typeTagger.js\":\"683aa2ef45dd6e48\",\"/knowledge-medium/src/data/typedRecords.js\":\"c44b20a672fe8019\",\"/knowledge-medium/src/data/typesPage.js\":\"cad0c5bcebc67d6c\",\"/knowledge-medium/src/data/userPrefs.js\":\"4a5f59d6f9e0fc06\",\"/knowledge-medium/src/data/userSchemasService.js\":\"192b93902c931c26\",\"/knowledge-medium/src/data/userTypesService.js\":\"90184da49fbf3ace\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"c628c2314c2d5812\",\"/knowledge-medium/src/data/visibleChildren.js\":\"d93d16cc6b282c99\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"e7f6c9e9de8d728f\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"27bc5db0ab22c411\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"201054582d2ba16e\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"cfe2556235162172\",\"/knowledge-medium/src/data/workspaces.js\":\"f610ce8dd8efcfaa\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"73789f826b7c8c8f\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"2d51af801d618e4e\",\"/knowledge-medium/src/editor/atTrigger.js\":\"0cfc7ad32d5bb2a0\",\"/knowledge-medium/src/editor/autocomplete.js\":\"faaa030fc756fafe\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"ee5fb7ac02c0da0a\",\"/knowledge-medium/src/editor/contentFlush.js\":\"4809372471ebe706\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"83fc47fc84cbbf62\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"00dbd2b132f89852\",\"/knowledge-medium/src/editor/insertImage.js\":\"2049c41fe5eac965\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"d33b18ccc50d594c\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"71ddcaa8d204f02e\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"43863d58da95ad68\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"ab2e2d0954393aff\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"b02bf05ba011ee08\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"e4ce8bb31b4cccdc\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"265d9b0940d1ee72\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"3036543058ea3dba\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"cb74278c5ce0e331\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"d0b4e3940b9e46b9\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"053b4bb27d215f42\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"fb95d56821374e06\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"5197ae42e5d41e4a\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"61296e3d1a2061bf\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"cf2f36f63490da01\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"0ec2b39631f7d827\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"7649ff0b5231989e\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"9a3b108846361001\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"f26b0160ebe47feb\",\"/knowledge-medium/src/extensions/core.js\":\"24fbe50528752602\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"6a6788163dee49f9\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"d086767d6a008c5a\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"4d08460f1885292e\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"9f384ca8fe5436df\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"bf17d3485fa42a2d\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"946782f80ff9f648\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"e6dd5bb1c0cd0b42\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"04c9fbdd2d8d76d0\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"3ca5788c6bec5783\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a1684f4c9f8231d3\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"4cc7fe34fc8be60b\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"88b46e5bfd24eb17\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"7751315f4c6a0fa8\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"4e2214d9aace41df\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"c47bde7846ab4aae\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"6d292b994a28240e\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"117de5f605ca7916\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"14489f031285c561\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"fe35a0afd4276ca7\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"0c25e783caad4c51\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"62a812df911085b8\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"2cb368a63ff13290\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"3c44392e6999cbad\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"bb4df68b2b7fe37e\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"30cb6c92465268ad\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"12617e63cf592c78\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"e037bacfa7463ced\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"0ba434e5921b3e25\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"d304276c47fd939b\",\"/knowledge-medium/src/facets/facet.js\":\"e6dbd38679cb5f7f\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"93e4caf2188603d3\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"301fddbac74d853b\",\"/knowledge-medium/src/facets/togglable.js\":\"df5a928b72ad98a0\",\"/knowledge-medium/src/facets/variantFacet.js\":\"b0a982e032d52c6e\",\"/knowledge-medium/src/facets/verbFacet.js\":\"0002f4d545224fc8\",\"/knowledge-medium/src/hooks/block.js\":\"34e8daeaf4835009\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"96f2170de669c48f\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"c7faa47ecba8014f\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"3be5ad678064c845\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"11d0b4d2e6ca683c\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"ccbb0aca25249412\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"b789932063ced7d8\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"1f9ce0af4fbd13cd\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"c1ffa39cc20f3cc3\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"90863ac47f28c216\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"9d8231a7f43336d6\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"ebf21581a449af4a\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"d5e5a983bbbaf059\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"5914dc4e9cce870c\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"f1bf740eb9e91191\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"4073c81bf891f82e\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"1755480e5127b37b\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"9b1fbcb6ba6acb9a\",\"/knowledge-medium/src/lib/utils.js\":\"fafa47b32d420c35\",\"/knowledge-medium/src/main.js\":\"0d9deecb004209ea\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"12d2a30e65567d68\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"1bc9c7d057462338\",\"/knowledge-medium/src/markdown/context.js\":\"d6e1b1165462535b\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"4454e7438d7a64ca\",\"/knowledge-medium/src/markdown/extensions.js\":\"e6a19d0fa45a6360\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"abceaa341dec5f4a\",\"/knowledge-medium/src/minimal-editor.js\":\"d0886a87cb8d4f3b\",\"/knowledge-medium/src/paste/armedCut.js\":\"ca64a1c4dba467fa\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"02a3f90dbd88b065\",\"/knowledge-medium/src/paste/clipboard.js\":\"dabaa0c4a77d5bb2\",\"/knowledge-medium/src/paste/decision.js\":\"0317375b1d14feda\",\"/knowledge-medium/src/paste/operations.js\":\"94c8006d9ac2fa6e\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"7e6768c86bf09df7\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"d0c49336832ca7cf\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"8504e1e2700f03ee\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"913dc2d38d61f425\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"3c178929eee5388d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"e5ae863b02b4090d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"42a80c0410136f0f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"2bb8d377bca23553\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"f121e4b0b059bc02\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"27b8c7ae50cb1552\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"dc4a66e9efde1e4c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"783b8c8a4683ed83\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"5f309c176f9ea5a7\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"28b937a9cd6a7dac\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"e86110ba19c4703c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9f5021390848d6ff\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"ef67febeb6f5ead9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"4ca25a360bdc246e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"1b420a14097cc3c0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"82b59f752af58603\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"3d9b15c0258954ef\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"11878795ed8ca4d7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"03ce1a174c494264\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f32ab65d909e9b1b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"b46d4a40d3d59eb6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"ad9f479808652564\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"a0c8d57498c77acc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"bb60d2ef717339f3\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"517530d1eeb2ab82\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"ef941b95aa7d67e9\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"5bc027f42c4d7c6e\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"e26848643ba0f773\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"526a21a5ac753a1d\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"836aa2da12ef6fce\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"19ab7d5dbee8b065\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"f875eec49daf10fe\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"5d25ee323739bcbe\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"a31db33eef1e1b9b\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"3743d23ddf3f24b7\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"47ec905e99e77e91\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"483e7860d33e7851\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"7d20781263790fd4\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"8fba147e0d946be2\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"564b4328e1e30086\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"04eab47ef9ace26e\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"0b438a3b33aa0847\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"21d7721c7d4a97df\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"0c4c56308488d7b7\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"1b09b3ea882b3d27\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"028be55e45d797c0\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"217fd9d2419f4abc\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"b883d7230bb85418\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"f8413960d9eb8ffd\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"6cdd86bc06ca0103\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"7931b1f562528050\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"34ade61a72371c0f\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"a5580992b47a70cf\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"6c2eed87bdda4996\",\"/knowledge-medium/src/plugins/alias/index.js\":\"7a39f1c87e36e543\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"331c8a80f037c956\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"cb69f934407080e2\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"c77ae1fdff653f14\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"eca14a2f24bd1398\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"000c49ddc1fcf32a\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"17f77b638a1e96ec\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"79b4fc82ce31a7fe\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"9b98199c2de1f297\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"3b244c403e107ac5\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"2e1ae649c0c2ceb3\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"9f6607cd7efd8642\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"efe4b57f8b644bc9\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"2927c5987fdf0179\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"cc92165c218550f8\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"5fae288b6314e654\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"fd017207e34d3927\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"243391906e16356b\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"4b17c24fb61cf0e4\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"eee6238483b885be\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"e0e34746d9bae6b8\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"5e73785f4b0adbd5\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"ef29449e6cfc3624\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"87e52350cc428b53\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"713847f814a1d31c\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"c0accadc41e2234c\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"38c4046cac002323\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"045e482e3c470b80\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"35219c104f03e1c9\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"ba6dc6cb9046cffd\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"c9a8bb1ab652687a\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"fd572a5c893959d3\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"6f6ab7f64b17ad09\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"c73242d45ab78e84\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"7d43aee100a7e29e\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"27d21cc6629ef57a\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"bac91feca079f4b1\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"95e2cdd743dc2c45\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"3f7c29aab0a9de19\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"8a4162bcd088d26e\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a3411f45eb1a96e1\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"eeb619fca59b48d3\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"b621a205cc529928\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"69534a5b383cebcf\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"3bda8a8c7e4532a9\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"9b2efdb9a8e9e4b6\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"09b8083f28042f58\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"c20976ea267e96cf\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"53278e7c5727c50c\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"6304936eef92f37e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"00fc8b9831aa2090\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"04b31bd6d4e7a4a6\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"e87ca641724aa564\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b5964f172140126f\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"1d9bba592180e10c\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"03be1a12ce0426b8\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"eecff3adbd0b38af\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"6b82a05501dc7045\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"551a2ff3791c9b99\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a3bda6b777a96b5b\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"cdaeeacb1ba3fe05\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"46939ee6732300d7\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"9257570827f1a3f1\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"e99cb77f45fbe199\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"d7d8750ebce44a66\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"89f8638f29ffefb2\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"9321e2740e40f365\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"25d2f0a5501bcbb8\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"c21da093d2cbbabf\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"f984a4b9e0eec1e6\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"bcc46e88c3502223\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"5a7fd2f8da2f0a23\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"7ca77d8de87df866\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"ca70f7129b600efc\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"00df4449c550082a\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"00625d0c9b1aef99\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"f463f967b9af5cec\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"861cbafcf39d6d39\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"fca67470c0cd4dd5\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"e3c09082831ba6c6\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"3ca8607c731f17f4\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"a63f9180e2b97262\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"7146fc5e441e4475\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"20b31e263970a363\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"48ce51003f46f5bd\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"66c2c516e48fd98d\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"73b7f165b2eaffda\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7a93a114c8ad0264\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"721fb4725ea70b8b\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"b1ed18bb2a484e67\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d259d6b941101a2e\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"683f74aac20fbaf3\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"ef1b6a8f36f10f6f\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"ec637990153bff68\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"9658bf201e9d9a42\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b0193e4a0252ff4a\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"58a178aa768058eb\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"2a59f7f7f6a9acea\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"f6da63b8b407ea38\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"cb8402371c0be5d4\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"fa12dd65e0e3c32f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"b677edcff048d3f3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"1b44053194b0dd6a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"f03ed3073d9b6cfd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"852f9ef17caf1b2d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"7811d093fa23286c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"1d3ed8cc4deedd27\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"81742768ca99265b\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"a3bd027117c2a013\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"615fafd4f4215c1f\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"a46af00ac003c0b1\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"e1178d0ce9b968d3\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"be6dec6029bf35f2\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"a925ed713f0c4dde\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"9e975324feec407e\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"cfbe05b8701780d2\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"71ea752b99efefcf\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"fd0bc909b285f612\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"2ae16c7e5ab9c465\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"35740183e7063630\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"ecf6928250619bec\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"f08976de4b127617\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"b21531690ae55119\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"ae31e12c23489bec\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"0bc48770f7df6278\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"eda698e2e7a3f044\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"ece7f82757a83878\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"45eef80be7b3d81c\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"b58830b6ea8ea5ad\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"867cc7add891ef16\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"4bac11a181a6ac47\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"8c700d5011d974e7\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"1f120d56177381c6\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"91eb331baf517752\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"f30fdde2e8587051\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"f1343e47bb28c3a0\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"90a004f83eea44bd\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"b86b504b0c6dc6ba\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"d7b7a50fd8ef7f78\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"e9b0ec31ae196f66\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"59f7d28a64a7bedf\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6f55068a2a5b8127\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"a5cfbb2683e7d403\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"313033e3b9b56ee3\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"68a5905c2a0220b1\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"f7f13fd748607569\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"29cba5fc164f94fa\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"1a434dc809186438\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"a95e3f8b56d91b4f\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"66e309efabfe3c45\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"a163c7a7196200ce\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"88d9321cd2b70f6d\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"29eb6ee6552d9b41\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"0ab7ddec4ad14fd4\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"a0d2d7e79ef386c3\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"e5ed499202fef9ae\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"1ca27fde98b8aa11\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"ca55ce5f30b6534d\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"1ec6feb2732ea881\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"62aff6763158822a\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"0d2c8d1a6510f8a9\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"5174386ce295a8f5\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"fdbcb1330ac71513\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"1cd38840825ce566\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"8272c880e9158b0a\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"67d0dcfdcead047f\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"17d102aa4cf9abf9\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"940680e9c1108dba\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"075c1887edcaf96c\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"3fdea3341340186a\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"82659b591ffb535e\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"fa2670355d942354\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"0da54c9308e14bb1\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"71074ffaea0b210b\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"8f56974b1475ca56\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4970d61fc9dcae7f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"8e73aa68d291fe37\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"e8142a7d7fb0a314\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"bf422bf46ec4eb44\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"392468eb0915312d\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"71807f182f436c94\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"7527f8e10336d722\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"67f5048f5e535226\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"0e8160caa7296986\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"b4ce69652d690fe6\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"540d6a4cb0d51f5f\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"9a32a14e8a605f9d\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"c0f2a02ed6049c3e\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"ebeb2b1ebf2aaec0\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"24310a6d113dfd59\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"0a8217679819b885\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"cbfcaf2d87c263e9\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"91b33aac7827cc1d\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"ba5e351ca3a90820\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"5aec1f610414bf41\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"28e1c3ecc4ae7f25\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"b5e69a9badee283d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b14cd822c9ec3784\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"920a928831ffe295\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"1b469de09628c84c\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"08affb1a1ed0d879\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"653a1f7f7fd5dd32\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"e54a6e4a495821c8\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"de2d4d463a52ca55\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"e02408dba61ee744\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"97efa5349951d63c\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"1f2c4068955cec2f\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"47e9241c397908e5\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"04ca5217654b22e8\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"03f6e8ff933dbed1\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"2858899cacf7ea32\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"c75e7f900f859d95\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"bb783f92ebf380cf\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"a3e814cdfd0b1dca\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"3f8db36f52660acf\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"60e9fae2fc338495\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"ff1b402ad54e26e1\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"558a857e0a842c17\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"6a39040033798bf7\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"e45192d644842da4\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e22d644561295295\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"548072a09c5f32b1\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"e4d5aa82a7cbaf84\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"6d4647ccbd7af936\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"fd5a967e73abaa17\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"2ae8290f29792eea\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"63224ce63619613f\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"f3199089d687c163\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"bd8383fd37bd919d\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"74ef1954820dcf9f\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"5fa44d5654c2c2bc\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"6176b821fc2c1b8e\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"b7d1722747ad4e37\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"4bd20a27797c0ec4\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"9bac8880e0707b1a\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"b0fddcce2a6da003\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"13a4d3cf9f951ead\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"0450dc95f777b95a\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"d0cccc9740ab0330\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"79f9a19201a0e8ab\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"5ab19f303c4f90ac\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"ea578676b418e368\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"86af1ab9ebdc6b03\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"ec8b4c908bd8e8c0\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"07babf80730fe686\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"587a80207980aa8b\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"58dbdfbfa15b1e5e\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"12130ce828d3d071\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"2b80da55ba97937c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"69723c57ee24302e\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"c8f9bf69512d8be3\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"7112f149f7359689\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"ac03fb5a71555666\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"e265e7ca05ba3446\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"4d333833a7b9508a\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"4765d4e58059cadf\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"7dc87576fad084c2\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"3da01db68fe35906\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"872a9ead59af6001\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"0e2603f35b6a1785\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"51ba0a1bc1edc47c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"24e86859e241fc41\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"230a8a4b388d9316\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"1ad0a692eefaabf1\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"6e13c8b6a473f4b1\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"8d5a5cec46475ba9\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"88a56deb727d6b39\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"154b0972554cff34\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"c31128bdc8e1cf37\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"1b79d6e7a3c1b16b\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"96e1e545a5da45aa\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"36185f43d34badd9\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"b76b99b74723976f\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"52396da78897d016\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"21ba428669399ee7\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"e7594ae178d16fda\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"0c8c41de5e67eb76\",\"/knowledge-medium/src/plugins/geo/index.js\":\"dd43c5c67f283ee9\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"c29b197929dad511\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"30f851f523ffec02\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"4a653ccbf7429cf9\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"e8ffce47d9a0840d\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"914a9e8d8dd4a9e4\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"552589e41017ae7f\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"9ded6378f4c06fd4\",\"/knowledge-medium/src/plugins/geo/query.js\":\"aa76cb1b59b44d3a\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"6b60f856fff7880d\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"97fe2d217f306ce8\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"1754c938ba651d0c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"ad92ec836f84943a\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"a8d15a15d84f29eb\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"d3fe8f719cb7ae18\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"9ceb9479e3ad7274\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"3c492d4fc3532a96\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"56fc72d21f935871\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"cdc2b1c742914638\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"224c266132c87e92\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"6a2913a44a3e7aaf\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"d5c231886488e6fb\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"24eaa867ab3e61a2\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"13020824a5faebbc\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"c6adef4e388c6819\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"0932760f6f14b4c4\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"1e4bf1f7f0b70915\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"4e563fe8442f621a\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"cd79dbb69b9c49e4\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"8a8c4323e7d4b6c5\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"880d2c65309c2413\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"6ac09a54220a41b3\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"ad5ae6877681457b\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"90c2e1c7ba4c7212\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"b2a4e79591715dfd\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"4c8136fa92b7222a\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"7a2f484eb6c0aba2\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"6037532c76167eb4\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"bd19e854955fac9d\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"12f7ea26fef91765\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"99c0086c6128ff7d\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"ea13de28d411f9a4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5b79ecc000e3e747\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"25a237c847e38a92\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"ae146f0691cbb743\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"340ecb1c8dfc42d5\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"b4db452d10fe1ab2\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"aa72178c10a74c8e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"1852269eb71e6ee8\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"8a9bd6a2666075f7\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"2c00826bfdce171c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"767c9cec9c3a0f6c\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"f129b84b36deb90d\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"f274badd39849ab4\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"b82319e5f7898704\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"c9504c484536c1a7\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"b6d70c3661d33e9a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"d5a21b70ce12b0b8\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"0257060bb825757d\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"877b32f1aeec41de\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"e69ece07c726a9f4\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"975793455d1427c9\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"fbb418959d2bc3e7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"371af832e7abeda0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"d667fabe067e0c18\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"2c70392858a3aa5a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"7be265e6623a0c1b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"49b1f92c6d147a1f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"3a91d60134265d54\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"ab4de98a8b4f7783\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d070086420c2ab15\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"775af0692acd3ba7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"67df7384cd7b48b4\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e1270323b03cc066\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"0b9f4c0c404d8230\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"d0eb0ef0c2ec0923\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"73560e50dd8b86a9\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"798a50ecca81a2b4\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"f8c43ad9cd269291\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"8a8fcbfad5fb8e3b\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"5926de6715187f6e\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"4c8214aa02bb8219\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"5628adf654a57888\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"f720a3f0b1cd16bc\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"f4fb088186a90f0d\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"b947d9f610609d4b\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"a81696375efd9c8b\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"0b7ede0a7ab1ff0b\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"c67d172a17648845\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"aa9977ed7d8c7318\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"4fce06947da25eb2\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"fb374bc602400259\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b8d854a37dba2576\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"a8d99b0405cef27e\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"7c41332040b2cd0d\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"916f131273cadb75\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"0f042997a59445ee\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"0a648b8c2a621a65\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"3aac72bb9975bb6b\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"2270a90da58d0285\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"3e3e0bb6d5e690ce\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"eca41608bfac4771\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"f92fc7a8a2890daa\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a2a3cb030c213ae4\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"cfb7c77d51ce12da\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"fa09718c23ac8259\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"2936ba6b1cf642b5\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"74498a352bc7aa65\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"11fb4238ac4cc4f0\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"51085d663e9f5fb5\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"4a76cbc0d99fd336\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"f07557c45e301a26\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"1fa60b6fe73406ee\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ac43a745bedf8f4d\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"c341b41ada703bbf\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"022cf8c77330fe2b\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"292746d69f4baded\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"8aa85a4a8d145fa9\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"3b94460ac65ef61f\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"09b623a0652e900f\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"381059c841f53a45\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"509e61e3984be609\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"be719e6105f437df\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"b336057725a7f04e\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"aa589b633c44fc66\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"05bed039924dccef\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"d64a9109089a69e4\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"e349a8a5cf28f665\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"9cec3e95456d368a\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"07de334fa918fd32\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"5c29611e5aa50b21\",\"/knowledge-medium/src/plugins/recents/index.js\":\"b57c3919ff7d3a23\",\"/knowledge-medium/src/plugins/recents/target.js\":\"6d1108dd93d8f503\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"e0f0ffb9d5637205\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"322017a0e1b124ed\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"16488a7dc75d9cd0\",\"/knowledge-medium/src/plugins/references/index.js\":\"58841fe98041278c\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"6ecbaca61309d326\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"c68ad4e34f11e513\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"07ed12c414ed1f9c\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"90ee21551396a682\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"e2f92e1a931dfa28\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"bbed4bbc95994886\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"910aa2b33cbb00ad\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"9d1148938a0c469e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9aa28a8089c7098b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"df2473bc8f506f71\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"7ba16530ee80a59f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"3715dbcbb5d14629\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"f2bf49c837b0c235\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"fe179890e9280bd3\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"f30c4e51eeaabf20\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"bb0f8d1478117fbe\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"76e1a12c37dc4b4d\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"71aceee27245631b\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"22519675007c8f2e\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"d4cd363dcc67520d\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"260a33b6b48f08f1\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"63e1756fae2a9001\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"c29c8a4c6fc3b66f\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"108c3afd405ffb55\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"bb9538f724a07659\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"e30d940566434ee8\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"e2666efc54e3163c\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"001584df941b0707\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"5454e5256acc7f83\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"b089ca6443f5950d\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"809f25103d80a80e\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"1c898c2828b696db\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"36a2871701a908e5\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"19e6e449fd19a1cd\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"a55343e971c5188f\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"50571d7fd1e8e389\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"6489f24bc7fe4cc9\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"a0f8ce5485805cb8\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"f80ab32d583d928e\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ce8540feef122175\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"040a482eb1189527\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"611e6c3ef7521923\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"a2048d8ca9632109\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"7bccb872a6939068\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"1144e84661844710\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"db373f28083b3898\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"acff889d14c957f1\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"2379cf88574c8a8f\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"6e2f1a3f6bff50dc\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"183521388fd85c32\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"c12235cbd8becc6f\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"dc6e514be58adef3\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"6050a587a3ba49bc\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"7dc4f2d651162113\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"3ee702e6ce31a5b8\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"e4772c9deb04fedb\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"8c717ac8365929d3\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"15f5d92a551dba9a\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"ad93becd035c12f4\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"ef22899b9e2fa051\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"d54ad7c622f39848\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"ddd8fd1e92e6d439\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"84a4260a74e5ddbe\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"8e423e9ce0b880f4\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"3af707a6a6761bbc\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"514e21f04e3d5c00\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"46d1048c27f32299\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"c4fcfb2f192e0c2f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"6a809a332ab324d5\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"8f68eab344b16737\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"07981ad1961ec159\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"3d6bb8bac8c5aa0f\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"ff24ac2ec99903c2\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d69f4e00abb9be5d\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"5a440bd2baf2e02c\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"11bc13d07108dbec\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"59d1df9d211d7886\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"b9ac13b4ee397314\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"cf274fc94a173498\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"61ac65252fac1274\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"edf527c4c02ef573\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"058b6e0e30129563\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"d11091b18f2a7a09\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"1f25991fac16479d\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"e3582d0845068936\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"d56c136ac41833f5\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"ba644b5108fa0b96\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"51f144c74a853149\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"826d2556b61df2fb\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"76148b7b4c789f79\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"aab39926437f8a49\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"523b3f997dc81550\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"b2831cb9dd749b5b\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"910186e5b971580a\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"090e20c918632310\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"88750c79951cb60e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"220275d1380c787f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"6af105261a699b91\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"d2f7cb335868670d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"1355b57055206127\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"2f409c3a517ded91\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"f3663be2a3925c80\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"046a77796729f786\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"c1024eb9408e2467\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"c6e0521eeff8df2d\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"8645e4e2c487847b\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"1d003ccf52a1455b\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"239e726872339606\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ae57cc499ad2fac2\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"fab8946427125e36\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"cc0171c650b65239\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"66c6895172d37892\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"ad6fc067fb3e1e79\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"7637f2beacef2a6d\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"71a60836e23fc712\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"8861202ac8679cf0\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"bd57e42aa789649a\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"c87f0d4011046ff4\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"d5a0ee04586c0920\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"e671f752bf15dc21\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"9cabe4998870347b\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"524884c5c5572605\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"4f0709f42c2c4610\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"b06bbf7c59e4303e\",\"/knowledge-medium/src/plugins/tables/index.js\":\"9be0fa927ce0cf31\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"deadc05475175608\",\"/knowledge-medium/src/plugins/tables/model.js\":\"a8c4a7a04ef42bcb\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d964f8472aa757b9\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"78c326b64c786917\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"c2c2d3c86c8ce940\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"e46e06fac761d110\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"0fafdd4364b4c006\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"c43d3610530b24ff\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"59c53677c0561f3e\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"1cb3d9d5af767cb5\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"e1343275f43d3e27\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"5fffe34a97d1e915\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"ee0b4e0ad9a14a11\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"badcaa8db5df0ca5\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"86ba047113468e8e\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"b70032de2f632f83\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"f52f01d1f59d118f\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"e33d02e59cf51ab2\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"cc91f6bc7999a961\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"df971fa6640665a9\",\"/knowledge-medium/src/plugins/todo/index.js\":\"91f3816463f94e18\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"4ecc9c05556ed8e7\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"fda16df381761775\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"20bea4b4f43ff670\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"0fb6ff0355b5f70f\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"7aa991c604e98e8b\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"7fda5ca5049f398f\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"188f4552bb986d02\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"09c6612e7d599191\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"870f89349f753e9c\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"dea7969d0c36eddb\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"00009a034160cfd5\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"0f36f0c940cc799f\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"6df110cd5af93851\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"eec9e2ade3cf3a2b\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"300cb94a81a9ea8c\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"fc309f4dcd877568\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"1770d2dae90612aa\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"1724cd0d505ba5e0\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"e8e41070f5398680\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"3e8cc4ed1afa7a36\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"414178c1ec5bf2d4\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"d765dbc285218222\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"25703a60acb31d77\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"6e39df767bd950b5\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"4b9cb968a982b4d2\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"521b3b661805a2ef\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"886684453bed12f3\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"4133755bab5a3df1\",\"/knowledge-medium/src/registerServiceWorker.js\":\"4716ad1b35673f79\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"def85b16d8646c4b\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"3f0cee04cec1c95f\",\"/knowledge-medium/src/services/authStorage.js\":\"09a4cbfb2f0902bd\",\"/knowledge-medium/src/services/powersync.js\":\"9ec980e508bc2515\",\"/knowledge-medium/src/services/supabase.js\":\"5d0cacfdeaa5fdd2\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"df5038b9d376e33b\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"1f5e2c88fe599744\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"a3653bd625bfc23f\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"a998847bae2d7f85\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"bbf0191a63b8630e\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"5d7ca3bfbb32ebd8\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"4490122745fd589e\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"e9217044a9dccd25\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"10a5bee551582e7c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"b835015b26494cdf\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"385fb0c269bfb88d\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"aecd25a89aa6e1fc\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"1b5f76dbde05604e\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"c9fce410a9bbd414\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"c7e7c109426e886f\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"d9cc565cd4f31488\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"596a2a4dcbe92bab\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"59cebe1be5e0a280\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"5a0405ce1595f550\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"a888c66b9962bfe1\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"3426cd1d87322591\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"2ad7c5464106f884\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6b8e946b41c4ebf5\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"376cd8e421bb9cf9\",\"/knowledge-medium/src/shortcuts/types.js\":\"dd83c254a5380607\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"8e462b8a411d4c44\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"caf52d999d8ebc4f\",\"/knowledge-medium/src/shortcuts/utils.js\":\"a6287819cf6be30c\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"8b4ca3206a3ca091\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"7a527894b0b8548a\",\"/knowledge-medium/src/sync/byteTransform.js\":\"837173601d971656\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"e11bb61a16000258\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"7650f6750e521d8e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"17fef4a9cd986466\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"958a2fb989676cff\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"07e56bda6510002b\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"1fb8cd7ea3dc4b37\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"2ababd2263be0013\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"082aea400e7b79e2\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"6c0b3c261d073477\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"44b7ebe5f9ae06e7\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"a42a36a3f6257970\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"0f11ad2f989a931d\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"b8ca3c83b4cb13b9\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b14b5948241e9d10\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"8373a45e5fd299fa\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"acaf9c96a0b21196\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"8d6f3f4feb8334f0\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"9aa01d204ee9ed54\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"7999f09022bf7d67\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"3dcfce81b8a5d595\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"cb1d109f2b2390c8\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"13b2066668247ac4\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"e615a008002f0c12\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"dba5cc732b1a395e\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"258951a2101246a2\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"bcc6c7263f281197\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"926d5117236dafe5\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"3cca0435f684692f\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"2ca0d70dc2662858\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"f0bd86ea316d3fbf\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"baf36ce1fb315563\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"125f681bebada17c\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"8a9b3d0260872350\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"4fa067c3b5b3526f\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"5bdb0850aa7b7699\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"8b18c1b7a60a0127\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7c2b461661af1722\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"67f8145d0a56fd54\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c31ca4f5cbe55b7b\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"d473c7c9d31030ab\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"80ee4a5264eeae2b\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"705c955840477403\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"14f58d5959dc9730\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"75fe53c1ac3097ea\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"4caedd87dc586700\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"dd4010e863911420\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"8d6a607161c6ea72\",\"/knowledge-medium/src/sync/transform.js\":\"5ad0fc85ba2df7a7\",\"/knowledge-medium/src/themeBootDefaults.js\":\"a9f576bd7376ddde\",\"/knowledge-medium/src/types.js\":\"94a5e6922726f27a\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"a59933ce9a7599b4\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"7866e93324e3e56d\",\"/knowledge-medium/src/utils/array.js\":\"a50ef05b50176843\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"03e614ea1d99221d\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"ba873f8b4bf621ca\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"5fc40c0405c7fa1a\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"bf1e0c9273644fb2\",\"/knowledge-medium/src/utils/callbackSet.js\":\"e3fbabaa0cac4282\",\"/knowledge-medium/src/utils/clientId.js\":\"d77c2b4ca782eae2\",\"/knowledge-medium/src/utils/codemirror.js\":\"2cf3cf09f9e2c0b6\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"1c719a1ab3684af7\",\"/knowledge-medium/src/utils/copy.js\":\"e0499a7c8f386062\",\"/knowledge-medium/src/utils/dailyPage.js\":\"300afcd2e7c7f8f6\",\"/knowledge-medium/src/utils/dbForensics.js\":\"12d3ccbcc19f2b0d\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"1d21d1d75d3e5933\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"95745a9c0f92eaa0\",\"/knowledge-medium/src/utils/dialogs.js\":\"2d0af89288c30534\",\"/knowledge-medium/src/utils/dom.js\":\"aa910bdc15e67ee0\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"ed26685e4a7fee85\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"da9fc2c252729bdd\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"8b104e938f42fcce\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"00618c32cc6bff75\",\"/knowledge-medium/src/utils/flipSlide.js\":\"b7f455c49d0045fa\",\"/knowledge-medium/src/utils/fnv1a.js\":\"67f66c9c9a87515b\",\"/knowledge-medium/src/utils/formatBytes.js\":\"5f0f301ccf963d8b\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"4ac4cc3d89b09a45\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"e7e3840925c5b88e\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"166facfa1dc5eb65\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"73326ee4bef9e02f\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"91a35c567de9dd50\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"883ad91fe19ff040\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"9c10a51cef3a3f7c\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"90f15b51dfcb8016\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"ca46935827738a41\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"8eba2bbfcc0c6e91\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"5f20ab7cc6d3f080\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"97065d86f5b235f7\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"d430adbcbf42fdab\",\"/knowledge-medium/src/utils/markdownParser.js\":\"b7ef645e761f45d4\",\"/knowledge-medium/src/utils/memoize.js\":\"f36e4a2d5a8f3630\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"b62aa56defbefb1f\",\"/knowledge-medium/src/utils/nameList.js\":\"fce1b8fe3a764bdb\",\"/knowledge-medium/src/utils/navigation.js\":\"a7a786215cb72265\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"5a8d21eadc85f0fe\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"581224d04d56b02b\",\"/knowledge-medium/src/utils/panelClearance.js\":\"193e01b5a3c3450e\",\"/knowledge-medium/src/utils/panelHistory.js\":\"a5aec86f294c994e\",\"/knowledge-medium/src/utils/panelLanes.js\":\"42547e80b70bd29d\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"33f481601190dfdf\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"1d15b3e6fbd9791e\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"1b8964c55b84262b\",\"/knowledge-medium/src/utils/platform.js\":\"78dc0dceccef203c\",\"/knowledge-medium/src/utils/pluralize.js\":\"4e8aa3feca4b0f8d\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"f5492ac41c009b76\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"19e9895ffec85279\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"11c5332905cc0e4b\",\"/knowledge-medium/src/utils/react.js\":\"0dd73855b6d58178\",\"/knowledge-medium/src/utils/relativeDate.js\":\"372877f3add003e3\",\"/knowledge-medium/src/utils/relativeTime.js\":\"2921a31a29204dbd\",\"/knowledge-medium/src/utils/renderScope.js\":\"152ddb6473575a19\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"c34dd3c3ae94f1ab\",\"/knowledge-medium/src/utils/routing.js\":\"82e4087eb658f892\",\"/knowledge-medium/src/utils/safeMode.js\":\"da377ba5b422cb45\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"b6d5f1be7b3972c4\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"391147f0f375d524\",\"/knowledge-medium/src/utils/selection.js\":\"e8b32ec0d3ee6f11\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"576251ab3da32dcf\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"9948aba951296080\",\"/knowledge-medium/src/utils/state.js\":\"23355db54b1b03ce\",\"/knowledge-medium/src/utils/string.js\":\"bfbac62beb67e261\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"09d696435157f9be\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"e2b8a9a380b4aae6\",\"/knowledge-medium/src/utils/toast.js\":\"1bd3b7a4394e44b7\",\"/knowledge-medium/src/utils/toggleStore.js\":\"7ab2f3a50ad54ef0\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"62bb953b9084925a\",\"/knowledge-medium/src/utils/userActivity.js\":\"bc754cefa3fd7f53\",\"/knowledge-medium/src/utils/viewTransition.js\":\"ceea5743031bf125\",\"/knowledge-medium/src/utils/viewport.js\":\"6bedd23abd2080ab\",\"/knowledge-medium/src/utils/webLock.js\":\"01967dece34a1917\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"0e2733b6b9529682\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"4671eca4a88e7581\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"fb10e3060bc17a39\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"2199bc7840fac8e4\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"b1c674e638c02e42\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"f80733c9e1f6e3f2\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"0ba543ae0c1cc34a\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"ecabd6e0159de821\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"7f1cb3b82437d03b\",\"/knowledge-medium/src/vendor/react-dom.js\":\"fceb3238896c5886\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"b7177e384ec08d5f\",\"/knowledge-medium/src/vendor/react.js\":\"841aa7c71e6bc007\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

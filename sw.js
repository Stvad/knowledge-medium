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
		buildId: "1043d80e9f7d-1f6b3aa3",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"985fa628d7db1070\",\"/knowledge-medium/index.html\":\"985fa628d7db1070\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-6-mDAi_5.js\":\"6bbe84201935b55d\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"7a2d83d53a6c0e2c\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DYYrlunc.js\":\"5a3fa572a6b4f4a0\",\"/knowledge-medium/chunks/FacadeVFS-DpQr-owM.js\":\"dc811bfa92a4f05e\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CqhAF1PM.js\":\"eb4b3438f29ffea7\",\"/knowledge-medium/chunks/MemoryVFS-rR6-oGQX.js\":\"6af0c0621df11532\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CySlijdz.js\":\"78921bdcdff4a6cf\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-Cnv9UhUU.js\":\"f93f6a7929babc49\",\"/knowledge-medium/chunks/Preview-DFy5CDzj.js\":\"5b841db8364a5b45\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-Fz8YEY45.js\":\"cff2fe2dee46fc04\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-Cpy6c8iJ.js\":\"842dcd64dd05e79b\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-CjWpS3bB.js\":\"44dfa4b453a5889a\",\"/knowledge-medium/chunks/freezeExtensionImports-CKObUlB1.js\":\"7d72320cf97d25bb\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-2NEW1mj9.js\":\"3d2def6ffcd0ce75\",\"/knowledge-medium/chunks/react-B4SVpnGk.js\":\"2f17a8ba76307774\",\"/knowledge-medium/chunks/react-BEYF6eD7.js\":\"63f0a58b5b7a2eae\",\"/knowledge-medium/chunks/react-CaOX_eBx.js\":\"6e49bf2e24630624\",\"/knowledge-medium/chunks/react-CsrVwdGc.js\":\"178fa000d3623237\",\"/knowledge-medium/chunks/react-D_3PNtyn.js\":\"1c68adbd5e5598c7\",\"/knowledge-medium/chunks/react-DwGMsqtk.js\":\"9fea03154783f625\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-V281EU4v.js\":\"14ebc3e09153ea96\",\"/knowledge-medium/chunks/react-dom-server.browser.production-D00GuF32.js\":\"aceba2f399e46a86\",\"/knowledge-medium/chunks/react-dom-server.edge.production-GnFouPKC.js\":\"eedbfc7cda6629fe\",\"/knowledge-medium/chunks/react-qcNptn89.js\":\"1a60a9737c6ff04d\",\"/knowledge-medium/chunks/server.browser-qXzBvb0n.js\":\"39841ff1ebd46082\",\"/knowledge-medium/chunks/textarea-CRbGZJZP.js\":\"609b567717f7d211\",\"/knowledge-medium/chunks/ui-CvNs9lhU.js\":\"4c66c749aa9606ac\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"1d442a809a02bf45\",\"/knowledge-medium/src/appUpdate.js\":\"82c83c831221f798\",\"/knowledge-medium/src/appVersion.js\":\"7a24c070df40011e\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"389a46fb9689a511\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5cf9df82f922f5d6\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"96f5b8c71792b0de\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"8cbd315e24a0b9da\",\"/knowledge-medium/src/components/BlockComponent.js\":\"625f419fdba726c6\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"0ad4e3470700617c\",\"/knowledge-medium/src/components/BlockEditor.js\":\"285f02876bd1bab8\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"2a1ad051a1fa3e65\",\"/knowledge-medium/src/components/BlockProperties.js\":\"e82708329af4de71\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"aa701cd4a8af12a3\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"aa17f1cb95dad4ce\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"ee011f6614a954f4\",\"/knowledge-medium/src/components/DividerHandle.js\":\"b04d10030ead83c8\",\"/knowledge-medium/src/components/DraftEditor.js\":\"13a2715e90e4e740\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"1d74c66ad81c7dfa\",\"/knowledge-medium/src/components/GutterPill.js\":\"2239497ea6464a10\",\"/knowledge-medium/src/components/Header.js\":\"0187dd56473a0c9b\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"6ae3625c4903b321\",\"/knowledge-medium/src/components/Login.js\":\"3f7a51af975c41e5\",\"/knowledge-medium/src/components/SourceReview.js\":\"56e54298e18a285f\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"9d58b0f638cc2b2e\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"f2ecb82ae82bddcb\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"1ad9cf940e50cee6\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"24b635348e6b4b09\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"c4b19c633a373db1\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"efd34b676b53d78c\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"4fb6e1f14912d042\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"33653472d23dc056\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"fad1b40b341d5621\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"ba237de2f3280654\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"d8aef613e1be5fdf\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"1a78d89e10627729\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"abad45d57ba4e05e\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"f93f940cc4e75d55\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"52244be524df1ee5\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"2c9b33d68694b05e\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"06b5cc7d0de41208\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"ef3a29d5829d7684\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"4c3b6236903fd012\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"2bf6473bad3a2d7f\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"fdaad5fa280a0ef5\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"f19bedb4fc9f272b\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"edea613fb3bd9da1\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"07e258b6567eea4b\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"b06ffb907742811e\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"dbb73e0ae497de07\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"faa21c8e5e5edb79\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"85b6dac04d80c104\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"c063f82933562d22\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"00f3c8fe5eae03cb\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"9ad6c3ef81503d4f\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"8d748124075b6a55\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"6e6691305212a8db\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"71d278f25a0258d8\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"84f35989398a3085\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"c77456121e149e64\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"c060560159aaee86\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"980cff797f857e2f\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"0e53592d646d6684\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"23bac99c920ec361\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"b7dad0059651775d\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"ea91e7936195eed8\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"ae6b239697c61e94\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"37692d81ce7dc901\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"7be59a118f2c7dcc\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"f3472f807eef5818\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"2028fe988eff08cc\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"12d2b698364aa80c\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"2adb16a09b72aed4\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"ceaf955bdc37967b\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"dd7f2933685a9b50\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"eedf92cb840981d9\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e8868f21ed746486\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"8a0b922b463a0915\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"4a5ed674a3e1b239\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"962e687782fd20d0\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"9d608bd9068d65a8\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"c0079048b227b3c9\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"5e3dcd5bc87bf84f\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"bc6f6674506aa547\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"6d72a60bab4c3a01\",\"/knowledge-medium/src/components/ui/button.js\":\"fa2210e48a626374\",\"/knowledge-medium/src/components/ui/card.js\":\"b32d5b793a548dab\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"64866ca0a1be19ea\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"dfbe6736820c3aad\",\"/knowledge-medium/src/components/ui/command.js\":\"98204c49fb232e9d\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"3f6af829b488f6df\",\"/knowledge-medium/src/components/ui/dialog.js\":\"993f65df97bc3d03\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"917e4d846f1205ff\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"e82b46e568501603\",\"/knowledge-medium/src/components/ui/index.js\":\"d456d50e9088203d\",\"/knowledge-medium/src/components/ui/input.js\":\"fec118c2b8babac6\",\"/knowledge-medium/src/components/ui/kbd.js\":\"b975418782bc7e00\",\"/knowledge-medium/src/components/ui/label.js\":\"2c54c8245ac0e765\",\"/knowledge-medium/src/components/ui/textarea.js\":\"b6c6664a98b8220c\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"9ebc49e5c9d8d195\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"6ceee8a4c4d4be4e\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"4876beb4206a9ca3\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"e1f4299a8131be47\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"8af802489749df77\",\"/knowledge-medium/src/components/util/error.js\":\"338688b14e7bba7d\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"f14bf205791a0ea2\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"a31a8a0d429aed40\",\"/knowledge-medium/src/components/util/suspense.js\":\"899852527da4ca93\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"5cf23e3066564e82\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"45b8e36948a6b3bb\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"13b27fdd92895da1\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"8f8118647b24dd78\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"feafa5ba3535db81\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"b18519eac043a0d8\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"87d1144105179541\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"3dcb7db3a4af19e4\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"e6a9089f779b950e\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"480dc48140a3877b\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"1a18726e588ee987\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"54b8ea134269b735\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"d9a6e85db42cd30d\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"6b4e75fed9723472\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"f0afd8cf8037579e\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"6417d268b5e38f22\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"2534f74d9ad7a2a6\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"ed7d1cb4ae2a2a50\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"06b9fd61514ba8f4\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"3bc1280df8cb5189\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"97a501c52744a322\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"af024c937c02061f\",\"/knowledge-medium/src/context/block.js\":\"3644992092088ea5\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"6bdff9471fb6a261\",\"/knowledge-medium/src/context/panelControls.js\":\"1c242b2afe3279f4\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"1f96f1e40fca01b6\",\"/knowledge-medium/src/context/repo.js\":\"a6ffbfdf5421b4e5\",\"/knowledge-medium/src/data/aliasClaim.js\":\"20e09a10e7157a88\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"26018fc152cc03e7\",\"/knowledge-medium/src/data/api/blockData.js\":\"8fa0f8c2928fbb5a\",\"/knowledge-medium/src/data/api/blockType.js\":\"534a491ed6d19c03\",\"/knowledge-medium/src/data/api/changeScope.js\":\"e74070fda8acef90\",\"/knowledge-medium/src/data/api/codecs.js\":\"4ab89c6083c731c5\",\"/knowledge-medium/src/data/api/derivedData.js\":\"87114dfdfdcd5227\",\"/knowledge-medium/src/data/api/errors.js\":\"595df7580642e1bf\",\"/knowledge-medium/src/data/api/events.js\":\"b52d98a8b167e80c\",\"/knowledge-medium/src/data/api/handle.js\":\"7c413a33b5cf72a8\",\"/knowledge-medium/src/data/api/index.js\":\"78faabffbbb7b7d9\",\"/knowledge-medium/src/data/api/mutator.js\":\"2108ba6d44390128\",\"/knowledge-medium/src/data/api/processor.js\":\"131c863258858a16\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"0b08fb48b6b756c9\",\"/knowledge-medium/src/data/api/query.js\":\"3e44f047fb4a97ac\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"5cb6f3aa4e171a3a\",\"/knowledge-medium/src/data/api/schema.js\":\"7c413a33b5cf72a8\",\"/knowledge-medium/src/data/api/tx.js\":\"7c413a33b5cf72a8\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"ee1dad332d8facb6\",\"/knowledge-medium/src/data/api/user.js\":\"6bfe17a577cbb17b\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"ad9830103871ef4b\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"57caf29af2affc0e\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"3134affd980c3aef\",\"/knowledge-medium/src/data/block.js\":\"854714d519067d3d\",\"/knowledge-medium/src/data/blockCache.js\":\"a7037a5ab14c7c51\",\"/knowledge-medium/src/data/blockId.js\":\"74113a6934c2d6df\",\"/knowledge-medium/src/data/blockLiveness.js\":\"61ad91441fd34da7\",\"/knowledge-medium/src/data/blockMerge.js\":\"58ae377cb29388cd\",\"/knowledge-medium/src/data/blockSchema.js\":\"30fe657f1db65a5e\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"6763bb053e3758d9\",\"/knowledge-medium/src/data/blockTypes.js\":\"982ef78b406d3796\",\"/knowledge-medium/src/data/childrenView.js\":\"418c88f75a6a2042\",\"/knowledge-medium/src/data/clientContext.js\":\"f962ca83fcbc9c05\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"98e25b1544cb71ce\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"59b18203ce1866ba\",\"/knowledge-medium/src/data/derivedIds.js\":\"c759d48b3bd680b4\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"7a9b2775952d7310\",\"/knowledge-medium/src/data/facetBridge.js\":\"d0e4add68df7ea56\",\"/knowledge-medium/src/data/facets.js\":\"5b9da57cd6c61558\",\"/knowledge-medium/src/data/globalState.js\":\"c6393bcf2af90c0a\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"55509493e5885e24\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"7acea97190bcb2ec\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"d706f7e0f60957cd\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"7dd7704be2f0eea0\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"9bd6dcd6fa14a965\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"8382ddb8f0e95354\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"6f93d1deb0dc7da5\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"0fbafa78490d4cb3\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"25649015001fb79a\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"cf4ed3989444fb01\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"951088ab7ed32d87\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"42415a0e666e4dae\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"dc890de9eb626cbe\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"772eaef9fad7984a\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"b87321684f4c934e\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"07ad15fefce89b74\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"a775bd01800134e7\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"c4d90f083c0ee67d\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"5ea68b75de0de818\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"90d49ab0e712e207\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"86df230327c69abb\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"e0a99597222f0aa8\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"5f768bf1b69da9ad\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"b6bd27fdaf252bca\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"dff733d5a5042f84\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"e9e55591ac93a031\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"475dc91fc3309b64\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"4c677795fea17371\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"86afc0bfa4c6cf52\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"cfd7236d5ce4df8b\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"8fe92f1df1106877\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"9a3df3522fb74ec9\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"340d5a582b3ff767\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"2757728e4d54841c\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"54cef753eae8aeff\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"c108281def6b31bd\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"2567e777c25c252f\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"b1141e5b785105c4\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c5fab66a7985c3be\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"52f89e851f223ae7\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"f676c5695f1db56a\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"f540858cc1ed6dfc\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"6fc3932d9f681896\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"a900c3175e3fcf49\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"421c6c675cd43ea9\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"c03af6eb12ad8d72\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"8b7c8e757de7588b\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"2d9e1e915860bbad\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"cb8025102114f226\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"730478685b13c808\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"93dbb0cce657cf80\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"1b4f20d2b5136729\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"3df4f9534d12a6af\",\"/knowledge-medium/src/data/invalidation.js\":\"51b70931125d190d\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"0cfa6273878c9b07\",\"/knowledge-medium/src/data/kernelPage.js\":\"0494b76ce62e17d9\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"0417d888d66fdf3c\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"8d2f87685780316c\",\"/knowledge-medium/src/data/localDbStorage.js\":\"ada5f6d0605e391c\",\"/knowledge-medium/src/data/localDbVfs.js\":\"bfa4495713895150\",\"/knowledge-medium/src/data/localSchema.js\":\"d3fc7712c57dfdac\",\"/knowledge-medium/src/data/maintenance.js\":\"3e85c2c6d5383112\",\"/knowledge-medium/src/data/mergeProperties.js\":\"5f689dbee1a694c3\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"69411e2ce21535b5\",\"/knowledge-medium/src/data/migrationsPage.js\":\"674ec0883a02a8f2\",\"/knowledge-medium/src/data/mutators.js\":\"b356eb7fd3091c10\",\"/knowledge-medium/src/data/openEditorState.js\":\"8030cbc6e341d7ee\",\"/knowledge-medium/src/data/orderKey.js\":\"6e5c71bf1960095c\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"6c247f693ad61688\",\"/knowledge-medium/src/data/outlineSurface.js\":\"ebc05f1051e02a4d\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"4bd9bb69a126ce7d\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"e02d116e694ff032\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"276db29d9e4a6d02\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"407e910f0c7a7f9e\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"d71b5d372b0cbb36\",\"/knowledge-medium/src/data/properties.js\":\"0b9e718f719d72ae\",\"/knowledge-medium/src/data/propertiesPage.js\":\"98d7cba23a2f60f5\",\"/knowledge-medium/src/data/propertyChildren.js\":\"3bc108398e3e797f\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"32986dbeb6af4d3a\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"7b7611fa6e096934\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"f02e6f0910618fd3\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"f6bfd4a436d5756f\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"0a45aaa2ca6f46d0\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"97645eac720446f6\",\"/knowledge-medium/src/data/propertySeeds.js\":\"7695211e0a90113c\",\"/knowledge-medium/src/data/recentsPage.js\":\"787d2a3981d721a7\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"142229c703287622\",\"/knowledge-medium/src/data/referenceBlock.js\":\"662f2a608078afa9\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"8f12c68dcabe2b86\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"a8d1fc24eab05f81\",\"/knowledge-medium/src/data/repo.js\":\"703c299cb1f15873\",\"/knowledge-medium/src/data/repoProvider.js\":\"8ca5cc39c8c7234c\",\"/knowledge-medium/src/data/rowProperty.js\":\"b0ee50a8a6d0976d\",\"/knowledge-medium/src/data/searchFilter.js\":\"a3112c151add4144\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"a76743c34611ef09\",\"/knowledge-medium/src/data/stateBlocks.js\":\"afff14015e93513a\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"90613b90dddd5310\",\"/knowledge-medium/src/data/structuralInsert.js\":\"f528c8a7bf03624a\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"95f1e8a8e7278ae8\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"6da517286b23220b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"351a6fd5a83f0bc7\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"cbb757a328e00567\",\"/knowledge-medium/src/data/targets.js\":\"ac18470eb53c6b13\",\"/knowledge-medium/src/data/typeColors.js\":\"0a8b75d3b4cd2ce5\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"b5a2ea72664cd2d6\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"01656c1e4f8f4530\",\"/knowledge-medium/src/data/typeExtraction.js\":\"e7c9c08f18ea678c\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"2ceb758dcf31248e\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"02acc184681312bf\",\"/knowledge-medium/src/data/typeSeeds.js\":\"0fe73a1d065f3f38\",\"/knowledge-medium/src/data/typeTagger.js\":\"45f2de092448a61c\",\"/knowledge-medium/src/data/typedRecords.js\":\"c1ca0726b13e2e77\",\"/knowledge-medium/src/data/typesPage.js\":\"9353b2793d5e1f20\",\"/knowledge-medium/src/data/userPrefs.js\":\"1feda4bb25c9d0c1\",\"/knowledge-medium/src/data/userSchemasService.js\":\"9a9b6f6ccb3c89cf\",\"/knowledge-medium/src/data/userTypesService.js\":\"5448c236212423bf\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"fd6c6b3c91221afe\",\"/knowledge-medium/src/data/visibleChildren.js\":\"69eef9dbb2b7061a\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"98bccc6f03564fb2\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"d374604754f19dbf\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"ed13f480e3027cff\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"b2e4c382c16a7d2b\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"d80ad2c302efc0c6\",\"/knowledge-medium/src/data/workspaces.js\":\"4074d8ce902a7223\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"e9e3dc115fee5825\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"20d6d70ad5da68bb\",\"/knowledge-medium/src/editor/atTrigger.js\":\"3f0a1355bf3413c2\",\"/knowledge-medium/src/editor/autocomplete.js\":\"a77ced089fa8016e\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"6ea5e5ee2e659553\",\"/knowledge-medium/src/editor/contentFlush.js\":\"25366e212c74171b\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"418222b144482bc7\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"5a72f8b984ad5a26\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"ffddc788c4a23ffc\",\"/knowledge-medium/src/editor/insertImage.js\":\"5804fb3053e0fc5c\",\"/knowledge-medium/src/editor/openReference.js\":\"ce1cfc57e4985754\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"4cb380339f2bf546\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"3e14d4e0ead18803\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"62883da3f0d81287\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"091597751933bdc2\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"c67af86e6349476a\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"985f05a7eb5361bd\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"8e59bd06a18d273c\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"55d5f2c4ee2dcab3\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"6d5a3efccdd6a862\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"26f341326fa7ff21\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"80e8d5eb9cc0c338\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"7947165761e44497\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"c7f8ec9545b89cc5\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"e00ff457e391fdc2\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"9fe18550fe5715e6\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"2f07b8083b4702d5\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"1f5e08e2eecd6434\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"48ed8395fe676d21\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"752e70994ef197ab\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"386adbf2f930194f\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"d6c9937aacc60f7f\",\"/knowledge-medium/src/extensions/core.js\":\"0a85c58d022373a6\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"0f81cc83acc8821b\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"75970aff45a335d1\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"732a20c216c9a76f\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"cc685b130b73bd40\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"2e4c583c7ba10a17\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"140494d87c425cf0\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"73eb7a6e0cb9ddc8\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"ae0dda7ada4ea967\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"89416bd713641902\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"145cd5c3e550e256\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"1973be7857ac4118\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"e6d1e57fd8de54af\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"a599a86233f99158\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"6b222d8d9cb1f853\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"f236c2aa8ee0f020\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"ca0416a47e1a8bbb\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"725944ade344d632\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"a46551d2cb3e2fc7\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"97ce8285dae23646\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"b3368c07485418b1\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"58964279d762293f\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"3e6990950618d9cf\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"eb3f06aa5d6e0c0b\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"59658b8c1845f3f1\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"10f47bdf1e3723b6\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"94e6d6ad2c9825b8\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"91066767f2f21d3b\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"a4835824dd7c402c\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"7807ed0923088703\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"00418d45f61201c5\",\"/knowledge-medium/src/facets/facet.js\":\"e2c62471ab32d300\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"4ac53e1c43117858\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"07e8d57c357e0cea\",\"/knowledge-medium/src/facets/togglable.js\":\"8776ce5637d8d29c\",\"/knowledge-medium/src/facets/variantFacet.js\":\"c547da8ead3a36ba\",\"/knowledge-medium/src/facets/verbFacet.js\":\"dd7a150bde006b09\",\"/knowledge-medium/src/hooks/block.js\":\"aa9cb3430008adf9\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"56d9e5ff00494510\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"e4cf15e948ade43c\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"6a709c42c9bda758\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"caf80469be1b073d\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"59909d4298887e16\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"3aeba7cb17a03703\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"790a28ff375a91c7\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"d24dc44ff518536d\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"e131f7665a5297e9\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"638a01881951255e\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"e95659c75e860510\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"a757e5ba79fdb93f\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"b5ab044b0af47732\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"5ad03b793571c468\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"623a4f59c1a59327\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"1e4971e05f8b6f5b\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"69a5d53e6d49029b\",\"/knowledge-medium/src/lib/utils.js\":\"dc901ac0f67def31\",\"/knowledge-medium/src/main.js\":\"8ce36f1bfdedc3e3\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"72aff477b5a0c809\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"93652bc547d9cc83\",\"/knowledge-medium/src/markdown/context.js\":\"3b7a9179086943eb\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"ccc0c5929ebc4712\",\"/knowledge-medium/src/markdown/extensions.js\":\"89e876841d44699c\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"11acd82fe2aa1f14\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"3d962df99425280a\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"0a8c85c2d3905abe\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"6ce5184e15ddb9ff\",\"/knowledge-medium/src/minimal-editor.js\":\"44f9bad8864bc89f\",\"/knowledge-medium/src/paste/armedCut.js\":\"970d821fcb0bb3e4\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"9d08fe96901ff92e\",\"/knowledge-medium/src/paste/clipboard.js\":\"7db7fba778659317\",\"/knowledge-medium/src/paste/decision.js\":\"911407a43f2cb829\",\"/knowledge-medium/src/paste/operations.js\":\"c4ed9b599aec3b50\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"d08fc18285096b47\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"839948b1460c4cb2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"50b284043838e8c1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"6bb244de12eab3de\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"50cf27c769003f6e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"aa4c0769cc687edb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"3837bb118fa48e12\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"977e6d132ed1ed60\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"d9515529f467f59c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"39b435ded81681ac\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a9fd355f3f999756\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"aaf730466ce003e3\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"7953bf87ecafc23b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"05ff2e6b23b699fd\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"607ffe9af243076f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"67ae0eea04dbcca4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"ae3f96b7a8d33528\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"53a7f5f0684b8a63\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"8e3ccc66e4c72649\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"6a537e9b059bc905\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"8ba8b7eab7515e90\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"de9807545353cf52\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"4cadbb60b8112276\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"accae9b1b898f691\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"49ef1bd8f6af1147\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"09d3bd0363f1104e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"454a8f0e307c93bc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"2ce681626c5b1ed2\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"c04f75d3340d83e3\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"a6b72d03b7614cc0\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"a18f8258b02a0936\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"51a8404376a64b74\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"a5108573fa279d70\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"f5d9c2599a80a24c\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"e10ba70d87fe9e7e\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"3879f2b65b4ff29d\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"b0c3eab7b42505cb\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"5436ce57eae352d5\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"1f08a61a7b72656a\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"7497cec503189120\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"35cf6c79962440a8\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"eb80ca80ecfd2c4e\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"8a8f94aabcec566e\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"ca370dc27d77eb45\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"ac3d9d763c3b9c97\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"5310cf6da448b2d1\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"d7c63c667673d3b2\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"9f5892b4f9809671\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"fc31bb08248b5361\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"5d47f5e76512e0d6\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"9958b926a3fe1969\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"cdb56ea937bf2c40\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"6d46835289faaf8c\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"3d9b5afdb87667ef\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"23a3e89af3934a54\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"e77a38ba22e40324\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"f2024c568fed1528\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"cfb1876e3acd15bd\",\"/knowledge-medium/src/plugins/alias/index.js\":\"a4fd7030bb2c139a\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"f4b9df661328c22d\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"751d51fc5b50126a\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"dd21d45c3dd02615\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"8bd5e92d73afb3f8\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"7a860f21ad5f74c7\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"e6740e6dbffd4241\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"4372639dea6a81e9\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"c08781a639f9181d\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"a1783742b51cecb6\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"290c282e8b2155d7\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"7f9228570a406a2b\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"1d8b6f3574b150cf\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"5fcbcc4a66058706\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"ddbd68308903fcc5\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"3c286819766ffc22\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"c9437b4fdd6f78c1\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"e89368cfd185bb3f\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"7280b1d7e986fc64\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"90277dcba3860011\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"28a35f0e7f146f9f\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"fe4bd85dab4d2f15\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"aa1cfacfc919cc28\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"e3d8e784c001936a\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"3a6ffd9d47c89b60\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"098cba6c6988539d\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"3fbe7370ba2a4dd8\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"9698c0f2b6af5333\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"96c3fc6e10d7de31\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"021e2a67dc27c6a1\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"6f56a5f3e97a73e7\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"dcf696a146c43217\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"10955de4a7b071a4\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"ca7e772d93533f22\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"31cafd6b19611989\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"55b2a7fef6cfe893\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"0ce052066dbad1c9\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"41fbddd1376795f1\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"72fc85d756062091\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"146a6ecbbe9eee8f\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"45e46684e24ea5e7\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"7b55cc441b01c79f\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"674419883d8b329d\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"8875269eebd6215a\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"7d175cf333db7c1e\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"ae6a704111ec4aea\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"1a59dbadc539c80a\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"7a207bebfdb47b9d\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"7b88a2b41746d440\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"7b98340c1d2b9485\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"98c6eadc5c1728ea\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"4944069a7452196e\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"03419130fa1ff63d\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"348771b00086a484\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"1bd0f53a0d4c3c0c\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"43b9f51fd8a8ac5c\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"a6de05a6ad8d047d\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"62a6c77270bc98b7\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"e50b7e6f330d3a0a\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"808e57369f820c01\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"faefbbe14111f2aa\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"04336935b7594321\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"f6188aaf8b5fec5e\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"5e14bf3f5c9cee86\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"541018b13a2a2557\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"ea73af285c2e8b14\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"2a7b627eb66b03bf\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"40e301047a28ccdb\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"a0bd14453fd51cfa\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"e155728685527839\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"45a61d5a81f15e75\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"3a8344c3d34ab876\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"4f305e05c6c8d40a\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"94c1ea4efd3b63bb\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"9736ddc0c0f8d529\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"b9b9372f41bd7bc5\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"f6e673c2a8370824\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"38461ce35b6f9cff\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"ecc0399c031346cf\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"0eed3862e75cc79e\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"07d12932f0af23a1\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"44dd9e7b9a03860e\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"8897d01ea9737c29\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"5e6fa4a296de86a6\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"64eed985bd7f7686\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"b889d313b57f2d69\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"23818850c36b6f22\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"2d78d5207877782e\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"60b811d7e206ef09\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"e126dd1b0da185c5\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"f15bf2fc57dfcc42\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"3784ae658fbcbdfa\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"7746ce5d1482cc67\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"2d55a2a6d6c921ae\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"be066848b713ce78\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"935d88793c397872\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"0c41f2b6845e4db3\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"5164f4bfb5a84aa6\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"dab5e4ba3b9fcb29\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"0e5660ceb70e7faa\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"0f0a33f381ca7e84\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"0d1fd5a654276142\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"b9540be54e408b84\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"9ad0e61830e76a41\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e3cbf3b2cb987ffd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"1f3cbffc0abcfe63\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"e4f725b96adc726b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"30868093b72292d0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"6931c87150c9b7e4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"293ea32c8dd0a2fe\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"81a5603ccaaca315\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"0073776ad1997ee6\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"912c9d3ae06357e3\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"1839a86e5553b5cd\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"02e9f3813f5ed9a0\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"34a395dcf9818889\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"1e96fc29bfc56f42\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"4a064206f392f98e\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"8b160b35e3788ce7\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6a3a461cdb93e693\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"c9945ec3d765abd8\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"1877e303b052f943\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"521ad185e70069e8\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"30e6c2e7296a7b2b\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"948adaf10594706c\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"a842c5541f5c1233\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"72cf0c73e08896f3\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"ec343ba6ca586ad7\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"67106ca909d75a5d\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"b364106333c5e8ef\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"b6dfc4f959a756a6\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"aac7a9b42848dd65\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"0e0d9e010f281a2c\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"d40b3db98a848142\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"d1e59bfa04bd7b9c\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"c9652df5a2d47c79\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"73e8dcd8037f0a54\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"0445b276944ab54a\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"198b4d6cff7fc208\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"a6f17067e77c9dd2\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"ac329d30a34b4a7b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"26c3328457f74a2b\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"974778c060e08fa7\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e94c66ca03b6ffd0\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"48df5d0d328854ed\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"f8a51bf29afa698e\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"17c72977027db366\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"d96d0c268a5df875\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"1a6c33f04b547c17\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"37001e6cba5e1d5a\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"8fbd3ed7fcf7d0ff\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"cce76c73869e7ad0\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"1c52fc9c70a725a4\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"f37675fae3b9faf4\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"eb208dd980eadd95\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"ec4f4695bb0c533e\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"362b6c4bc425a9e6\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"b7aed539c3f97e98\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"673ec25d6fe0ec9b\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"c7e5444061321e57\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"cbc3288852d3e899\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"8a941e8d979b51c1\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"a2d5786f843de4a2\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"df158df99aec0777\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"ce8b374c9e4d8aac\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"4c3cc2db4aa14bf7\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"ffcb99a0529d038c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"cc1c5bde7bf6c052\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"12fb2331c628ea76\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"5170ec056782485a\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"3066d10f5906a8fb\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"1a42e580b10a2276\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"d58118d5b77ad1d3\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"30ea18f02370ae21\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"49542e296d155630\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"482b8449cf401e11\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"7b61b4efdafa0aa6\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"6a96032a8dffa49f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"b1491d2bdee759a6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"c70c8aa98f5739fc\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"8dc0dfa7b98c28d3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"dc5a05cfab092195\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"cfc833b7cd1215ab\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"31fb149793d88b50\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"2807facf08ae7864\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"ca152b9e3734dfbf\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"fb293d67c9405ad8\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"b0e42e5538b15393\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"3e0fbd3d17c3469a\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"c0c033318bcaa559\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"e0092b4515cb01c2\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"027e02fe9d65261c\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"579f044ae6658af4\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"1bc0d9e0af34413d\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"dd0ce1eb9c95d6a9\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"f769635af351ee69\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"f6cdf255eb03412d\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"e966449b8247c4d1\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"ef6abd42d478a59d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"da11c1f5cc05b2f8\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"5243f8e4e1b5f4d4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"404c3d42a49fbb0d\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"16dcd123565c07be\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"c32a7c901cad53df\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"5208beab24e88bf2\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"0cb7527ec4c81b14\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"dc3e4fb733922593\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"5db2c1bf44ada203\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"249dd1a7835dbfe0\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"c56ad469e80d0ce4\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"4471265d8709c595\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"6f1ef9ec12de6422\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"bacf549ff9ab8786\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"07a012cdd6acd82f\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"989dc0947933ccd3\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"a574a7b2b5fea277\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"2833490aba6ec13d\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"13fb96c60b2b051c\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"390e9aa3b9ddbf89\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"e44df71a4190c6da\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"2dceea89962810f6\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"7b772c7666b800ff\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"2adc1a480ce22549\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"57f474c4c71d9b94\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"9193aafe7758b6b6\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"275f724dc9e641c1\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"ae6886edd8eca2eb\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"9e3549a81580f357\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"d407a3b417ee5f44\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"1e0a6905eef0e54f\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"cb816b05a8ca28ed\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"13260447175ba950\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"cf31b88d2afafe5d\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"fe5081b20616af14\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"5466b2826d14cead\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"56191d8a35b303c6\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"b61f2b2d0248d4bf\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"02e3f91166c1fe74\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"4e648f1abb980bc6\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"96c853a1b921ed29\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"fc0836be5be6a511\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"a0b3082b599b0b0c\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"ec7f75f57122f3d8\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"0f9321cc5fedd9fc\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"35358f90bf43d3a6\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"7d76b52fd2cc5455\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"b7e0f63dbf677020\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"35912a26f06bc5ac\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"fb3906c082693c6f\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"386183ab0464d932\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"0d61d5439f1e60d9\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"9d4476a9727cda16\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"bb1b0dc5a39b73be\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"3a5338b7c3afe2a1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"9dbbdebc08a48eef\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"d4297df6414818d8\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"32f7045e0b409e05\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"304162f7ee5ab631\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"df774be9ba63423f\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"0b1c71c38f768247\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"e899e9d5524440ca\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"56762b966ad9d837\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"0082682dd53a39a3\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"be6102a49a3221b0\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8cddc3cf7fae3b6f\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"17d9ce62694211e3\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"e444c736497070d1\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"fe5d29028586a695\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"df0674fd6abfe29f\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"ea063e57949a4c4d\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"7763a49af9b0ebe8\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"babdedf6375c97bc\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"c494c54f3d4a7ec7\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"e3f20c98df7457c7\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"a7113730d5585f67\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"cbab4009adc9bf2f\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"306abde52fd4a075\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"8426bb1521b7a3a9\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"6e9bd6fe78c68951\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"8b0368709791f08c\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"4a92831175e08a14\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"ab46d4ecdee9994f\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"f363038ec31fa89d\",\"/knowledge-medium/src/plugins/geo/index.js\":\"6414ef0fe6c10ebd\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"6c1b7e9767fae694\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"e5ae982b629c15e8\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"807d910e95f48c30\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"eba09bb1ee0fa91a\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"49009b0dd7236a34\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"cdf3d3ade1dfcc32\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"eadc54d1a75aa8c5\",\"/knowledge-medium/src/plugins/geo/query.js\":\"7beac4f371d883bf\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"ebb65aeaadce861f\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"912fdb90819fd0c1\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"171cc90e4da60879\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ad8e1a11dff598f0\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"b7a48fd7805af8f9\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"5bbf74bc871a8d56\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"f8e7d80c0e2fdc1e\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"7e7ddaef261547d7\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"a4bb0149692be3f9\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"eb3b07939029c777\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"0686e5a15835e644\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"4c20fc4498fb20ce\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"f6ad484ad99248b9\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"f4ad126a78ba662a\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"4e7de7b3f285c339\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"a2bb8c1e1357deab\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"f48aed9b78af3427\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"97c1dfdbb5d37699\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"d16ed5d24edc8162\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"df5b89425ff393d8\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"c4fb157981df587a\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"05ac9ebf22f5dd38\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"cdf7e4ebe4b13e28\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"b661109b8815b27e\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"b602bfc4b2a86c82\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"7d24fe0f2d856eef\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"0ca0d961d629e118\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"c6ed9a5aca700f6a\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"d1e6b7a29efa0676\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"343915d6b88e1056\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"c7f7604212426b64\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"75fd7c3768ca6d07\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"f01332a822a337cd\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"4e59dfcaf95280a5\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"2d88cfe10f322f3d\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"cd632623a211e17c\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"785c4dedc580a0a8\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"e02551955277020b\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"c3d52d8af824ef74\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"083505961ff08ad2\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"5aeb2eb0c3bc7216\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"db9f42b1026b2105\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"c8daff3c32717dcc\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"38544e05a33f67b6\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"5ba56571b79b0525\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"899909866cfe2857\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"0e6d02d4a19b6b88\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"af42531c4d9d5e96\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"163e575521b7cce3\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"cf5b265afcf04c26\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"031270a3ec2e2ff1\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"cb090214b7e7c326\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"8849dfc1565a546a\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"f404cf9b96a76731\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"6158e86cfaf64e5a\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"ecc7879cf57beaeb\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"a3cf603d779ab992\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"9b10ed0a45291ca1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8f5614f1c482a4d0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"2d5f555d597079b9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"efc2b5d81c1db163\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"a2ac3104d509400f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f313c5de109635ef\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"181727fa2004692d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c456105f2121e37e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0eddff8fd4b1160f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"29881dda855ed16c\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a633906bf3cca9a3\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"fad646fc15251090\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"df0a962cf689a1db\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"ffaf416bf38665a9\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8c4bb433c81a90b2\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"696aacaae98cef3c\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"cdc1237741aafdd7\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"cc75c6c62238fcf1\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"e006a20b9653d1af\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"57f65d56bd873282\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"d6d36e4dc5293dd0\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"199a364ae3f35e4a\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"94540e2204f9589f\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"d22bf5df147f8018\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"48f5744385aa4527\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"8bba3013498dfb1e\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"928d7249c51edbf8\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"af57ceeece707ef8\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"4a8e83289380c56b\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"4ae2a3371f72c61d\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"93dc954ec271ebf7\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"020b1774a0fda4e7\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"16870d26cbb054bd\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"061598c78ae8e34f\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"0545c0d18f8effaa\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"480349dcdb8bd3e2\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"727d2149086e2dfc\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"5b5f330665c926d2\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"d812708cc9b8e769\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"0a69175bc7022e2d\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"57c55af642c2a2f9\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"9c17b8db6b0fb426\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"a2365f9a2fab81e7\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"6157ffaeecfaee1f\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"8866f58afaa53610\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"5ea452d3d0aaeabc\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"c522667040ffed4a\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"9c715e93c150ce3b\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"fc975d77caf07e5c\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"3faee82d7298c884\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"7337d272b03aff77\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"93654c50a97d9649\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"a9b22d9db2676bfa\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"f17641d94bd7324c\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"4a64ddb358c1b93b\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"8b0e93062a331f1e\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"a5ae029c11ec1959\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"d4bf3dea7a6a41d8\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"eb50202ff2d721b7\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"a42c3fab1cf39c73\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"bd906362fc48bf76\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"d8ea9da885c781d3\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"508ae1cf124f624f\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"e839bb30b38d2e9d\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"97b091b8b6481190\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"c7c256c31d30fde7\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"77b9bada5023a500\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"ba30505f6c75f244\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"372f62524cdcdbc4\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"ee43f0cae8991c91\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"ce63d020c73d6a25\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"b68650a47856c4ae\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"27cddbe31a35c150\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"fac5c032ad46423d\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"9a02e826ffae99ae\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"3b7fe1b53a79d767\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"f54587ecd505e7a3\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"0cae72c460cd4f1d\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"71f014103d969ea6\",\"/knowledge-medium/src/plugins/recents/index.js\":\"fb7cca0e6670fbcb\",\"/knowledge-medium/src/plugins/recents/target.js\":\"c84a533110a6e547\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"19757d59d88c82f1\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"ce93f5d1b0152670\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"208f525fa13ba98c\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"03bb11b772df2d09\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"08b0e9031bd83e0f\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"ae10520e6e21e900\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"99b4f5ea4babe476\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"e2b77c970595a4e9\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"198d41def28e248c\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"1336a2122a38074f\",\"/knowledge-medium/src/plugins/references/index.js\":\"10348c0d8a85d35a\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"4675d8f90e256a2f\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"5978993c4f267a0e\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"b2feec651318ead2\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"01f1eafc6e4fe916\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"5ae5b5775ad51eff\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"2c4550d13febb686\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"a1ed63e53bd66960\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e220165f93156e41\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2e0bc5b321bf32f6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"49a2d78db4ed2ab6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"455397640bd8dffd\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"777865a6ab48ee3d\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"3834583eea17ee2d\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"3f8a3b3975ce9706\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"b58b2feedda78279\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"7dbe540cf2323a38\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"42caf03fe238788e\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"26b6bc31c537d934\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"2c209e7a52e445cd\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"5fe9078f745ef7ab\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"50fb20fa60b202ce\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"888f9fe557eaaf61\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"d98744d56d143cc3\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"ff54b2e236805648\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"446967ff9ab8e4ef\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"8612beb376413ab4\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"d2b63b5555957333\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"004b120aa3f689bb\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"377c1b8e2c20fa0c\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"a2581ed346e6190e\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"e7313eb0631b3e4b\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"45a383931f2aa3f7\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"5a0e57dd18d1de17\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"4cf574b4c79a75f2\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"7060aa4a86a7bac8\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"4d38cefa547c89f8\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"4aa3442f57e440f8\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"fd93c6331cf5c059\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"ebb42ff821f51968\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"b2c9a4be8b1a0757\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"0fc03f3da8b35087\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"040b5b3413b902e6\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"7db7b31839b2a5ed\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"fec249b5f3ddf325\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"83cb2d0df34ce8ba\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"0085de0d23bed12a\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"cd5cd39347e985d4\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"a62e6e7e3eb64e39\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"110dd5560a451a8d\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"e617a8de74db483a\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"fba3acfd05b21600\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"dc78b455656119c0\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"15b37107c1de1ef0\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"b8124e6e5867b7b1\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"85f1171b0800f877\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"57b307343cf641d8\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"e53aecc930416552\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"8be5fb508b6b9a48\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"bc8643cdf273711f\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"5e575290050683bb\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"d41780d7baa1d751\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"cc316ee1b33fcfc6\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"2b1324d82a3a92b9\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"13d28fcfc889d43e\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"a484f53745eee4c8\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"32851dd19c309b4d\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"4cf78b73f27e471f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"680d1fad36f7d8e6\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"265653af1711f57f\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"dd0c80fcfeccfe90\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"722577a21a9c7f5f\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"02b1aad5c05132af\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"e562fbef08b255a1\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"703b4dd6b515c960\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"4348b393445f0f18\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"411ed84cf6aaeee4\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"dd91bfa75e6288c3\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"bdc0b1bf6984b068\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"3aee23816d038cdb\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"a7146d1a85953e3a\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"5fcc31e6148c6d9f\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"eb4e0a274a015402\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"ad02755fd4b35f6c\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"5aad4fa0f0b81448\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"18cbbd25263a6a1a\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"3bd8f663ab351331\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"d96ec045e3850327\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"7fac1b18e096ffe5\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"bd70f776707f165e\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"eedffafb0b4bd8e8\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"c9e3044c9022ad75\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"391f48082265929f\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"301fd7efc8d49655\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"f1986f7e452eb496\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"d4880a56deb65a6c\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"577761ecf22ccccb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d54a09f136cfdb6c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"686751fda4eb8d6b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"122dfcc07e53b4ab\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"9d379cebe24a29c4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"dc38eaf76d5d79d4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"87433396fe03e95f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"e49ddc474d4cfaee\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"5ed58239e4fdcef0\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"47527c9140de0d92\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"544d9dab043d752a\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"391dc97424593c6a\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"bbd9bd28bc016651\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"cea847d16fb49658\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a0cb0a6931d1433f\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"88336dc1c0cea0bd\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"3113fb72cb1565c3\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"e16ba51c996784c3\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"14c0f6a8d5696779\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"79397e1d8c2b0e67\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"72f8c5136cefea52\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"88391024032c3db7\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"5f890d09719cc071\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"8be0dff24d126ac4\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"c33ddeb18c67be77\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"b0e6b5fb5413ef61\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"dd8eea34fa008c1a\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"cc73ae318725c2d5\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"7eb0c07557c4f143\",\"/knowledge-medium/src/plugins/tables/index.js\":\"f69d8e25fa25f373\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"900fb7f984bae146\",\"/knowledge-medium/src/plugins/tables/model.js\":\"fb6c59d59e0163a0\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"ae1fcadd06319639\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"a66acc28b15f8fcc\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"b6e4cfc4786ca1a4\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"d9865b659ce23d30\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"693b96c1404da6dd\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"dec7db4df8addc14\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"6389efbad5421cf9\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"6d392e11815923d0\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"413c5a4eec9aa726\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"ac0d409bc3c6f57f\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"6bf13fc3c2de7984\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"40e3847164f16004\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"6048d87147c26270\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"8f822475cfe18548\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"5b16f6df21d8d32d\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"751cd8ed8f0fce94\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"55bd61cad91c036a\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"efd003b75b2fabaf\",\"/knowledge-medium/src/plugins/todo/index.js\":\"98ead51b646b2b06\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"dbeb90628e9530e5\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"97ace0db80b70f26\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"b3b43af5fbc6e206\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"510dca3a5d906e62\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"752d839e4db6db63\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"838eb22b98964a04\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"e2376df8f48282e5\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"91854d752b9dc60e\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"bcfe464330b13572\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"be8260ce18075de2\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"bdd50f0d5a98350a\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"f7cbf6842e70c9ed\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"09b4f442d2c987a3\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"f4bb715110cf9483\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"93b56a3586aeba78\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"2817c3d7998b8feb\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"06a1288691582826\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"9231c2424deaf08c\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"8d2850922817cdc4\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"dcad4556ca0784c2\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"7c5777f1ec0f5bf4\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"b2e781e23feca5e2\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"e9118ce70d593e61\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"141aee522875b553\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"a5081276bd0abfee\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"8cac73f4f86de568\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"dc6f884e8c5d0690\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"c1e32e81f80a7809\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"f562aa0df7dd18c5\",\"/knowledge-medium/src/registerServiceWorker.js\":\"acc87b227a1b1d83\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"42f4b992820b86b6\",\"/knowledge-medium/src/services/accountSession.js\":\"fa30f661ea1e7510\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"822672c0c929616c\",\"/knowledge-medium/src/services/authStorage.js\":\"565aa14c2c4fb595\",\"/knowledge-medium/src/services/powersync.js\":\"7a9c24d19f3dd87b\",\"/knowledge-medium/src/services/supabase.js\":\"a98b940a4217b083\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"6c5c3eb90d442a57\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"b025cfc58993d461\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"7e4cda9543110598\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"fd0456d9f463fc37\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"7f63647261654778\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"aae264b7807cacce\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"8a333185106de0ea\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"de3317233b1de3af\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"ffee5dc23d3eacae\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"70a19509d1fa16b8\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"d6b54554b2f92056\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"5147dd2fe3df68e6\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"80b229efb329ea82\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"e3e1e251e4bd5373\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"2c64b37898e864a3\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"d42def2c241c0e32\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"560fce66fb592356\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"cb89571db7e1a0c3\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"f9d4d8465393ab89\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"b5c40974bf163236\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"dc4ce2703458c934\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"3db67cc853b42abd\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"5351156af306f7b1\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"51fc1778b08af241\",\"/knowledge-medium/src/shortcuts/types.js\":\"79a0fabcf9eb123e\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"0ca1c32adbf7eb46\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"e2fba6ec81bd3027\",\"/knowledge-medium/src/shortcuts/utils.js\":\"2005a8f211620acb\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"00af00782caaa9bd\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"62f8f0a2ec0d2aef\",\"/knowledge-medium/src/sync/byteTransform.js\":\"f74b346f6b17f3cb\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"a65b58bd91214dcb\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"178002469c0a4606\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"2f9af31934822d9e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"ea4787b37e1ed12f\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"2aa69faa8723f9ae\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"81408556d80e688d\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"713fa023c3d3e499\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"91ae9a52a57e0f30\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"306703526ee5e2ec\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"45e0734f221cdca5\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"43c4215745c693c5\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"6165855698876eb7\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"165d95ac4bfa967a\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"882051929411698a\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"1030ce500bcd21dc\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"872d5842ed57f1fb\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"27f21d8e03c27316\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"cbf0d5a08805cd0a\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"19db101abff3940f\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"b29e937043cbf95b\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"745cb09fd7c1548c\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"bbf47d7aab3cb7a2\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"3b185fd89eb89e71\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"6b31f8518d2466ba\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"3ed1142b7a8c3ffc\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"1a5d4859ce8c45e5\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"0fa23863470bfa54\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"2a6f6f8db21f34a3\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"64243a4ff8594bbc\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"af9943afde08511b\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"d4f4207092125ca6\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"9a92df22fd868230\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"a46e64474e422488\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"0ecf81518f4cec42\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"13297a284cdd07fb\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"fceb3cdab0961923\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d309a3555f32b111\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"e94dce08e0023ea4\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"ac54bf375bc0e21a\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e12df5e77a4d3ab6\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"db72b9bda8988a93\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"e8ee64013a1388c9\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"fa397402b8e80415\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"26420b26d28d4ed3\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"7d8dbc41a2189296\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"eeff4e179c789f0a\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"9e3ed103dded81d3\",\"/knowledge-medium/src/sync/transform.js\":\"51e3071c02211062\",\"/knowledge-medium/src/themeBootDefaults.js\":\"a8068d2264a01740\",\"/knowledge-medium/src/types.js\":\"a43426394b5319bd\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"3c78c02a46be2fc1\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"cb362c3c4d7432f5\",\"/knowledge-medium/src/utils/array.js\":\"e0c247c30869e64f\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"a694faa3d9009329\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"378066ee9f2f9042\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"6feb8f5e41b3f12f\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"1b4643362523a348\",\"/knowledge-medium/src/utils/callbackSet.js\":\"5e8f62b57821398f\",\"/knowledge-medium/src/utils/clientId.js\":\"f33806aafd5bfb2f\",\"/knowledge-medium/src/utils/codemirror.js\":\"18d67bfbd450121c\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"617734b11da87714\",\"/knowledge-medium/src/utils/copy.js\":\"b8914bb62361c4f6\",\"/knowledge-medium/src/utils/crc32.js\":\"9dff2f377a3f4230\",\"/knowledge-medium/src/utils/dailyPage.js\":\"2c263a8e178c90c9\",\"/knowledge-medium/src/utils/dbForensics.js\":\"c21f036b22dc49d7\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"2b30ace1603b0292\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"01ca127ec580491c\",\"/knowledge-medium/src/utils/dialogs.js\":\"712f4a45b718ed2b\",\"/knowledge-medium/src/utils/dom.js\":\"432de0c9673b2032\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"b94e302bf27ec06e\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"e02fafe2707847e8\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"6f005a2014ec98c7\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"74357e22ab82a5f7\",\"/knowledge-medium/src/utils/flipSlide.js\":\"463b8086fbcfc4d5\",\"/knowledge-medium/src/utils/fnv1a.js\":\"319ec73e8e90371e\",\"/knowledge-medium/src/utils/formatBytes.js\":\"194e77a152428e46\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"5b531af9ab7c0d20\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"6839ff029041cb8c\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"4ce80b332672fa11\",\"/knowledge-medium/src/utils/importFile.js\":\"c34fed0fe19851e5\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"ad5ddfb22e863e76\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"4a8e78d7f16b01d3\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e81592da9464858c\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"7a8c261a5e8e6dde\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"05fcec3a18fb5e04\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"182e0b15ca9f8cc4\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"1a78b1a2f9bd3fa9\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"c1e58747d9534e8d\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"f89e1e43e59cf942\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"814f40aad55c1e1d\",\"/knowledge-medium/src/utils/markdownParser.js\":\"a2f48cb62547c513\",\"/knowledge-medium/src/utils/memoize.js\":\"c5f2fca236478c94\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"05fae5b032763377\",\"/knowledge-medium/src/utils/nameList.js\":\"cfda9456237820e7\",\"/knowledge-medium/src/utils/navigation.js\":\"2250eb30fbdfaff2\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"f8fd8483c2d41104\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"cbc2f7f2fd7c8d1b\",\"/knowledge-medium/src/utils/panelClearance.js\":\"bc01965852bdaf8d\",\"/knowledge-medium/src/utils/panelHistory.js\":\"90ada6f1af5d6fd9\",\"/knowledge-medium/src/utils/panelLanes.js\":\"8788d34c4378b772\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"1bb488600f178591\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"975d24ff636d8016\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"128970b3bb82d52a\",\"/knowledge-medium/src/utils/platform.js\":\"cf928ee6712a4c82\",\"/knowledge-medium/src/utils/pluralize.js\":\"12e5d6ad6b509e47\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"4225086b33dbd9ef\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"9c78482464c1417a\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"010482f58c64290d\",\"/knowledge-medium/src/utils/react.js\":\"ff8bf853728fd32a\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"ce1f40c1adde86ba\",\"/knowledge-medium/src/utils/relativeDate.js\":\"b3fd85e86f88c14d\",\"/knowledge-medium/src/utils/relativeTime.js\":\"834c06b15b4661d8\",\"/knowledge-medium/src/utils/renderScope.js\":\"17193ff205bdba38\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"ca30f3162d46c086\",\"/knowledge-medium/src/utils/routing.js\":\"6ebf40942b4525e3\",\"/knowledge-medium/src/utils/safeMode.js\":\"174e06d108c7f8bb\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"585be05c9f4cd0bb\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"bd57bd090e43025d\",\"/knowledge-medium/src/utils/selection.js\":\"6621f060f1e6a8a0\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"592c59e6e66af2b6\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"c1d1ec39a85b6152\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"d3c93e304b052f7a\",\"/knowledge-medium/src/utils/state.js\":\"d2636552cfe91580\",\"/knowledge-medium/src/utils/string.js\":\"5427a78a14e1c536\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"4d6a1b3cc519fa64\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"15672e68954304f2\",\"/knowledge-medium/src/utils/toast.js\":\"8097bde68ec8d55d\",\"/knowledge-medium/src/utils/toggleStore.js\":\"d417a0286f5d2c4e\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"2de648537a3ee271\",\"/knowledge-medium/src/utils/userActivity.js\":\"6481b2fb40598173\",\"/knowledge-medium/src/utils/viewTransition.js\":\"c475f2409481a42f\",\"/knowledge-medium/src/utils/viewport.js\":\"bcd73fb51655a845\",\"/knowledge-medium/src/utils/webLock.js\":\"690c21911cb2e4cc\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"e56d5cd5df75ac5f\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"43df835501bfb50f\",\"/knowledge-medium/src/utils/zipArchive.js\":\"027c357f917e6ce3\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"ade1a5f68350af95\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"db60e4e1fe40d534\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"ef3dabf6f4cdf812\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"9fe20f25ef7da3e7\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"8affed81e3f30d79\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"a480a3548015ba33\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"41ce5e20422006ab\",\"/knowledge-medium/src/vendor/react-dom.js\":\"36f838e2d604bede\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"bc4561534858feaf\",\"/knowledge-medium/src/vendor/react.js\":\"d3078724d63fe93a\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

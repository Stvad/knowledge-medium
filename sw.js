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
		buildId: "c79eb3978744-edb5010d",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"0aa97a2359bcfa8d\",\"/knowledge-medium/index.html\":\"0aa97a2359bcfa8d\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-3sXvUS4J.js\":\"5937a2d87fb1fa84\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"ab015d3e03ea6441\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BjFaQomQ.js\":\"9d89ac4e4072a81b\",\"/knowledge-medium/chunks/FacadeVFS-DeQFk5ka.js\":\"02932ee697d0be35\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BNJ69xGK.js\":\"ebd1e50643a865e3\",\"/knowledge-medium/chunks/MemoryVFS-5LAECk5p.js\":\"9cd78160a5397d85\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-C80O-m81.js\":\"882ee2c76e4bf068\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DEOOG_vj.js\":\"dc7e18e973f24c38\",\"/knowledge-medium/chunks/Preview-FLsPdNph.js\":\"50280ac377b2b62e\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BbNAcZJq.js\":\"6aba8bd3670cb171\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-iXSNVlCX.js\":\"3d7289c10fa44e06\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-COJNsQhl.js\":\"00b799e9583b3532\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-Dej4aab6.js\":\"19855df5be4b9944\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B52uCehZ.js\":\"79a98b2eb836d87a\",\"/knowledge-medium/chunks/react-BDVwyt25.js\":\"979ae8780c1ccd19\",\"/knowledge-medium/chunks/react-C6p_rB2a.js\":\"e9a4bbaac3d2d695\",\"/knowledge-medium/chunks/react-CAbnqA-9.js\":\"de1f88458d4cf2ca\",\"/knowledge-medium/chunks/react-CcxOliUz.js\":\"965ef54d354f811b\",\"/knowledge-medium/chunks/react-CxGE2CLx.js\":\"53d95e95b92f6de8\",\"/knowledge-medium/chunks/react-DfNzkSo9.js\":\"b59369873cbba97d\",\"/knowledge-medium/chunks/react-DqWsTnay.js\":\"74559519080a0914\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-fDFaeSh5.js\":\"a4085b68465593dd\",\"/knowledge-medium/chunks/react-dom-server.browser.production-C5tyBZxi.js\":\"9242826e516171c3\",\"/knowledge-medium/chunks/react-dom-server.edge.production-1_2lYZ8M.js\":\"24d936e2750fdf65\",\"/knowledge-medium/chunks/server.browser-DFNzHmgb.js\":\"36458b28885b6166\",\"/knowledge-medium/chunks/textarea-DPH-gabp.js\":\"0370699c0558f030\",\"/knowledge-medium/chunks/ui-DtHdvojm.js\":\"a8d1edfd27135f75\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"9b35d20d2814feb5\",\"/knowledge-medium/src/appUpdate.js\":\"c79931d6a1e042a1\",\"/knowledge-medium/src/appVersion.js\":\"eb104be0eba61ced\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"2ba934e9c73b35fd\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"b5f3a8b3b55434ff\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"3c79b64162dee77b\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"a22da39c42e6c6c2\",\"/knowledge-medium/src/components/BlockComponent.js\":\"3ec25394e34b8c2a\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"c876a47cfcdc14e1\",\"/knowledge-medium/src/components/BlockEditor.js\":\"160d14faba0ff223\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"ed699eaf0bbd47a2\",\"/knowledge-medium/src/components/BlockProperties.js\":\"3469874ae752b62d\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"008866011b0e9f3b\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"19264b576b7a2906\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"c048ab016679d56c\",\"/knowledge-medium/src/components/DividerHandle.js\":\"3b7703dfde4baabf\",\"/knowledge-medium/src/components/DraftEditor.js\":\"12f257756bf50899\",\"/knowledge-medium/src/components/GutterPill.js\":\"1a963d10a1b5b3e6\",\"/knowledge-medium/src/components/Header.js\":\"1d11cf5c24b3695c\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"0d378fd2a191b744\",\"/knowledge-medium/src/components/Login.js\":\"7cccfc425db4c18c\",\"/knowledge-medium/src/components/SourceReview.js\":\"02466355e7307ec6\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"1afd3d1d2afc1a54\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"1c0ed422780f3fc7\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"bd2e4d6b3608c116\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"a36606c8c397db95\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"fe095595da512808\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"32261c588c3c9c6f\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"1b77d7c166a40e5f\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"407cbd36e3784174\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"25498a571cfb8f48\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"09518eed40983014\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"542be8e27979abe9\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"29bc0af28dafe67d\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"801108b788f196ec\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"f1c98ab4a0a2141a\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"0faca6cf35076ae5\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"55a5505106e3c5e9\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"1a9f3ce0ab1e3125\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"c7827a3e56d59caf\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"3e0eb6bea2cab60d\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"ce8854c31b563072\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"a3c9fb9410868811\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"02dc872368e26914\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"a0af81b8c3a7814d\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"b6ea8f47271512e1\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"38845cb572bbfb34\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"ae4fd4911862ba71\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"3ecb507732d8053f\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"d0aebca041643f89\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"b2915fc2a365782c\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"39f7eede8debdde8\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"23f57a3f195558e9\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"bb12135cd30d06b9\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"78d91cbf2b195328\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"58c1be341d2a8c62\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"0c3a6c4f2015b856\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"22d39cd8fac4fa56\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"f232625dcd99c92d\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"e1d602519bfa1cb6\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"8c38e393cfb95565\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"47d4d28997f27c63\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"c73ba7aa7e6367a6\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"9937f9eee59f3de9\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"033861518e8a1bfd\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"14c1336c96ebd8e0\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"100056cd0ca9613d\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"96d64f2df35cd38e\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"6b93243ccb08ab40\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"9d8ec5602d324d4e\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"40815ea8308bf676\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"a022ea128ed569ba\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e6288903aac47a17\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"46a2694a1062ea02\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"3d80282e79aa739b\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"46aeefe443c1fdc2\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"04b1201297f5ed40\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"57b82889b3836ae3\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"61874a46898863e7\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"2f2358de8c27c9aa\",\"/knowledge-medium/src/components/ui/button.js\":\"8a2e30f6893ecc83\",\"/knowledge-medium/src/components/ui/card.js\":\"0e99064ad015ce78\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"0953cf9bb9fed507\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"ac9a7f1fb3082bc7\",\"/knowledge-medium/src/components/ui/command.js\":\"2666c1e6b213126e\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"d9a3a558ee52e8ac\",\"/knowledge-medium/src/components/ui/dialog.js\":\"87ca1ba50272b404\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"0ac10ffbd9cf5cda\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"ead5b6111b1d9bd5\",\"/knowledge-medium/src/components/ui/index.js\":\"a471e226f43ec64a\",\"/knowledge-medium/src/components/ui/input.js\":\"989f4e409e9c31c5\",\"/knowledge-medium/src/components/ui/kbd.js\":\"5cb3f188c2b85be2\",\"/knowledge-medium/src/components/ui/label.js\":\"3f6fa1be97529864\",\"/knowledge-medium/src/components/ui/textarea.js\":\"fa9abce225087aa1\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"a40498d1745d4ca0\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"3f405491761e8455\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"bb273bab52556dcc\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"3255b7253a209169\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"9333d5becae8e441\",\"/knowledge-medium/src/components/util/error.js\":\"b37f542d66caf0ac\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"180bf77d1e929d18\",\"/knowledge-medium/src/components/util/suspense.js\":\"0e85d6444ee83298\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"19ddc505295d94f5\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"e963108795cbd03d\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"d4f766ea93b9604f\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"25103a2d1758cdd6\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"99a9957603a37f7c\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"aae4c5f80df201ed\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"92fb50c24da76228\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"fa1b8fffa88f5cef\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"2a204ffdcca9240b\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"0a3aa8d899183ffe\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"9821714aedb54928\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"a61ec385693563d9\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"1f2734158c7bf674\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"7fee969db2bb5188\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"2ec97a232f70edbf\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"686a479bb8f5d21d\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"2d24a7ba6ffd480c\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"490fe814ef437539\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"20279444def0e20f\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"6c766736f269b90f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"aad3e856dd48fd04\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"40398b267f7e6de9\",\"/knowledge-medium/src/context/block.js\":\"20ff9cdc9a31d1ba\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"11fb40fa0c1822e0\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"3a0aec38e8330364\",\"/knowledge-medium/src/context/repo.js\":\"cd65486126e95977\",\"/knowledge-medium/src/data/aliasClaim.js\":\"0f1e40fba7d32afb\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ce50a9d01dedb813\",\"/knowledge-medium/src/data/api/blockData.js\":\"af031f4f2fa8f6ff\",\"/knowledge-medium/src/data/api/blockType.js\":\"ae408902545ed410\",\"/knowledge-medium/src/data/api/changeScope.js\":\"f7978a33f5dd0fee\",\"/knowledge-medium/src/data/api/codecs.js\":\"cf652fa9c8a53513\",\"/knowledge-medium/src/data/api/derivedData.js\":\"f25333cfd47908af\",\"/knowledge-medium/src/data/api/errors.js\":\"aeb9f69b68789051\",\"/knowledge-medium/src/data/api/events.js\":\"7545ad3c82543925\",\"/knowledge-medium/src/data/api/handle.js\":\"6d9ab5934de4fe39\",\"/knowledge-medium/src/data/api/index.js\":\"bd399c388dc99b3b\",\"/knowledge-medium/src/data/api/mutator.js\":\"7e0905271da798eb\",\"/knowledge-medium/src/data/api/processor.js\":\"283f18939ec65466\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"f2249bd1bb9c532f\",\"/knowledge-medium/src/data/api/query.js\":\"a1453aed11615d97\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"4a503d92ed2adb18\",\"/knowledge-medium/src/data/api/schema.js\":\"6d9ab5934de4fe39\",\"/knowledge-medium/src/data/api/tx.js\":\"6d9ab5934de4fe39\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"a3690584d1027ae9\",\"/knowledge-medium/src/data/api/user.js\":\"f9232a533c1ecd7d\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"50e9863f0e4f509c\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"a9cc2dcc65867447\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"cc6fb5773e2001f4\",\"/knowledge-medium/src/data/block.js\":\"eaf0af3c979ce7c4\",\"/knowledge-medium/src/data/blockCache.js\":\"a3fc2baf2a3da785\",\"/knowledge-medium/src/data/blockId.js\":\"d5ccfbd67d9313e0\",\"/knowledge-medium/src/data/blockLiveness.js\":\"00c57f93d53beadd\",\"/knowledge-medium/src/data/blockMerge.js\":\"b12164eda7cf1a56\",\"/knowledge-medium/src/data/blockSchema.js\":\"be441be11c763aeb\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0a86f8107e097ef9\",\"/knowledge-medium/src/data/blockTypes.js\":\"c0cc4f55836cf714\",\"/knowledge-medium/src/data/childrenView.js\":\"6499e9d7df3a44ed\",\"/knowledge-medium/src/data/clientContext.js\":\"1de855b6f3abec73\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"3df557f43a118397\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"21cea1218b1aee38\",\"/knowledge-medium/src/data/derivedIds.js\":\"ccc893e91768dab9\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"c027dd0079cb8e97\",\"/knowledge-medium/src/data/facetBridge.js\":\"3bce487b25d7fad7\",\"/knowledge-medium/src/data/facets.js\":\"caa9d4e31dd64fc3\",\"/knowledge-medium/src/data/globalState.js\":\"d369c9d5dacac38d\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"a9c143eac5802704\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"a3d34abca739b219\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"a6f3b0d036f137db\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"fde551294bf6f1da\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"3059f1bd7967b3e3\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"27f361c766e26287\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"7c328eb7a8ad5029\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"c802489c0edd4f79\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"04fef842d20f7461\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"29401d238f19aaa5\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"608e07ddc207c005\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"09a5aac79a22d069\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"2e538a01ea73f6e4\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"cc5029d6e9f20a5a\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"9056e9916d9ae4d4\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"0d22664b30c923ae\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"adc3414756790d0f\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"3275e9afaa73bbd4\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"67bc3670769273cf\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"61ff2041aff7ee0e\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"388e5d876b78a4ea\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"fd3246aef3eeed05\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"9fd10430e5acb690\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"51f3fed999977bf6\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"e6da6cb2154538be\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"c52fa824f0d46ef2\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"fcbc3f7ac6897fd0\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"0aa686f5490f5242\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"152cc29c713cb582\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"2a9eb8d1eaf1fc15\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"c6a33d5db61141c8\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"728bea752bbd89ee\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"d67e1e01ac808ce4\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"e2af48f40c6e5105\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"003edad0734738b4\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"7643285aeeb43be3\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"02066f9c96c760e0\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"fe8ddc4f13e1f1d7\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1b7903f8ceb594b5\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"645c49ffac89ee51\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"f3ef7be34574954a\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"37e30feedcfbd0f5\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"8090da6cad0ae8ad\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"3736c6c9d4a2082a\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"5f7a22c4a0b58f25\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"1265273e110c25fa\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"7ee0cd6c88aa1e06\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"a8423acff09c5b78\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"c105dc73ffde54ff\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"d02ef712754e5c22\",\"/knowledge-medium/src/data/invalidation.js\":\"6b56da3247f2f69c\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"7f09f1e9d347a575\",\"/knowledge-medium/src/data/kernelPage.js\":\"adb042eda43e70e4\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"a5482be5dd5e1318\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"1469b4940b98a055\",\"/knowledge-medium/src/data/localDbStorage.js\":\"4c6dfb57cf38c962\",\"/knowledge-medium/src/data/localDbVfs.js\":\"5fa6ed101c09997c\",\"/knowledge-medium/src/data/localSchema.js\":\"7e709c5783c5ae51\",\"/knowledge-medium/src/data/maintenance.js\":\"6bda50e592fd99f8\",\"/knowledge-medium/src/data/mergeProperties.js\":\"81c65e55daa70d6e\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"b61456839c0f3b1e\",\"/knowledge-medium/src/data/migrationsPage.js\":\"669f07a313547c0c\",\"/knowledge-medium/src/data/mutators.js\":\"2222273497cc03c8\",\"/knowledge-medium/src/data/orderKey.js\":\"2d221f93984b5648\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"f8982503ebc62f2d\",\"/knowledge-medium/src/data/outlineSurface.js\":\"acc3ddfe9dfae00d\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"f43bd9e8899ed54e\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"e8fb2f07ac12903c\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"396e9f2ee41db3f6\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"de337bf363f69aad\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"196efc8bf4c74b2c\",\"/knowledge-medium/src/data/properties.js\":\"9c90699d6950801c\",\"/knowledge-medium/src/data/propertiesPage.js\":\"76fbacbc88d1ea89\",\"/knowledge-medium/src/data/propertyChildren.js\":\"4d5caeb52206d330\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"befee17fa2acd40e\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"2d3e7f245deb8ee1\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"c195174676ddb410\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"9c9b22736f913f1f\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"b64d90f6bd144571\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"ff2d6a9717abfbba\",\"/knowledge-medium/src/data/propertySeeds.js\":\"f78343d8bc2cd0da\",\"/knowledge-medium/src/data/recentsPage.js\":\"773bd9dee95eff0a\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"a8d896c2d4ee3ca1\",\"/knowledge-medium/src/data/referenceBlock.js\":\"91ac111c7cc9d08c\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"1c0e6f0c64918c3d\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"d9cafcee15bc870a\",\"/knowledge-medium/src/data/repo.js\":\"795725614d00a006\",\"/knowledge-medium/src/data/repoProvider.js\":\"d58bc17c09557f6f\",\"/knowledge-medium/src/data/rowProperty.js\":\"ae0b75dc666efd79\",\"/knowledge-medium/src/data/searchFilter.js\":\"6c23f0b337a1ea17\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"75a5d575e623382a\",\"/knowledge-medium/src/data/stateBlocks.js\":\"34e8dafb2c26f6bd\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"05d2f633962cd68e\",\"/knowledge-medium/src/data/structuralInsert.js\":\"217960ce7d368920\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"6bab5ebbf8feb897\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"8e748d4364777155\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"14889501a04c6b12\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"423c63c0b4f4994c\",\"/knowledge-medium/src/data/targets.js\":\"98603b4ad2f1d971\",\"/knowledge-medium/src/data/typeColors.js\":\"f2133fb0efaa146e\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"fbd0aae268fdbeea\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"b88330e6a28a5414\",\"/knowledge-medium/src/data/typeExtraction.js\":\"a8a879830d55795a\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"1cd8a751d24e9040\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"f6b41ccaf34de171\",\"/knowledge-medium/src/data/typeSeeds.js\":\"75631bbbc4aa2bb5\",\"/knowledge-medium/src/data/typeTagger.js\":\"a558d4cc62933929\",\"/knowledge-medium/src/data/typedRecords.js\":\"6f20c9d2e47e8088\",\"/knowledge-medium/src/data/typesPage.js\":\"4dfa103e5ef11167\",\"/knowledge-medium/src/data/userPrefs.js\":\"69181596700709ab\",\"/knowledge-medium/src/data/userSchemasService.js\":\"01d5d65e4d7fb113\",\"/knowledge-medium/src/data/userTypesService.js\":\"d872c108d01fc85e\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"5cc75d876c616934\",\"/knowledge-medium/src/data/visibleChildren.js\":\"9b198771a03ed531\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"c760351ddde070be\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"77d6867264c65c02\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"745e0cdb9c1d3074\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"4f64e6c9a0228123\",\"/knowledge-medium/src/data/workspaces.js\":\"04082e052b5db90c\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"ba4adaf479041f38\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"bbc6538a8efd462b\",\"/knowledge-medium/src/editor/atTrigger.js\":\"d2358f98a0f25703\",\"/knowledge-medium/src/editor/autocomplete.js\":\"9788e8ace4366469\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"d83d1927757acf6c\",\"/knowledge-medium/src/editor/contentFlush.js\":\"34bd58a17c4000d9\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"9571f1f1fb38cdfb\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"3744789f6c04d656\",\"/knowledge-medium/src/editor/insertImage.js\":\"99163c884578e39d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"fd2d94d90376b539\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"689c9ac2fa3ef926\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"cd8fd1616d4b5a97\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"b5508aae5e14e1e7\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"0f58f055337f3131\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"0e4242842433752f\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"2a1f54e760ca06d1\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"b2790f9bbc8617de\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"58d7b8c8866a9848\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"a4760609f0c19c60\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"a85d9d6aa2f9692b\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"161c0abc5e6ca3cd\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"13ca181568d1dc5d\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"840d6e0b5a66ed3d\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"f3f165bf58ea918d\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"a3a05110df076d2b\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"85275b5fa8fa42f4\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"df3b7d853a52b564\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"7c0b0dfed62c61a5\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"b907ff9b5c53a8fa\",\"/knowledge-medium/src/extensions/core.js\":\"435b8bda08b8c8e1\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"877db515169b5224\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"1840a0741b430b45\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"87bdfe36a440360b\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"a76e8c43ed6dd3a5\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"4d7755fe524a1b5f\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"179a1972faf9ad53\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"e916c6f5eb41d383\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"aab859611e776a54\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"283e5ff890449cb6\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"c50552db4c5496b6\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"c52d5ba6da388d17\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"2a3cd3a263c3c969\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"3f62372f9983a870\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"e43aa0849c63801c\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"f2dce000770daed3\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"0af38c63fcc10953\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"6b252d1f8a81f677\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"ad16b2824854b0e3\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"536677e39abda476\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"988608e6f51a8ce6\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"3be24ae444fa37ee\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"5e2f5bcbdf29fb1f\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"a0b05b887f21ac88\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"ea2c7809bc52ea74\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"4f8dfa7c4e05346b\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"49462ea91307c1b5\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"0eff9d6d6aae8cac\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"eb8b82bb0401495b\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"705c1e0f9ebaa856\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"ffea42294a00314e\",\"/knowledge-medium/src/facets/facet.js\":\"2b843319dd0108e8\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"7ed42bf5ab30a81f\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"762669715489ef63\",\"/knowledge-medium/src/facets/togglable.js\":\"8c13701db9600b08\",\"/knowledge-medium/src/facets/variantFacet.js\":\"e887fe4d2e1edcb7\",\"/knowledge-medium/src/facets/verbFacet.js\":\"ee5343f43f69430e\",\"/knowledge-medium/src/hooks/block.js\":\"d8dd78c8802bf02b\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"0a4bff3529e56dcf\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"29ffb85dfea252bb\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"1d6f4b94c30b46f6\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"d8d21af0b3682e87\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"fbe29eda48b89564\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"a1382c90356adaf2\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"649cd16bd698c90f\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"7d338c535d6bd4df\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"0b49bea8683d697d\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2f1d8163b84e069c\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"58cf75d757c9b318\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"e5b58f1e59c449f0\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"89e061b25209a106\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"583fa891145f0de5\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"926e466963154935\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"e5b2e7c6ba02cfb1\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"00cefc8351d30a82\",\"/knowledge-medium/src/lib/utils.js\":\"7ad5cc88bce2c6dd\",\"/knowledge-medium/src/main.js\":\"cd71c4b4c9a3a21b\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"b124c79e682369bc\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"042fa1a5b3fae2e8\",\"/knowledge-medium/src/markdown/context.js\":\"35095c00c56ce05b\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"0376e47eea9c047c\",\"/knowledge-medium/src/markdown/extensions.js\":\"04698199a497439a\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"dfeaf765d172de84\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"c52808f435cdf638\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"30f89ed2e53c58a5\",\"/knowledge-medium/src/minimal-editor.js\":\"6e1220f71acb6cfe\",\"/knowledge-medium/src/paste/armedCut.js\":\"aa4237d321778cd1\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"ddad29723f537233\",\"/knowledge-medium/src/paste/clipboard.js\":\"e4896c106f528fd5\",\"/knowledge-medium/src/paste/decision.js\":\"b9a23c2472e42830\",\"/knowledge-medium/src/paste/operations.js\":\"632e921361092569\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"5c5eee6ed78d56b5\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"11936f895a3f68a8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"daa22d6f18114d52\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"c52d45ae8a1042a4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"5f67d8b376b5181f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"aba7a4c75db1dda8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"f5ea15bda767324f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"3805bc4beb32dde8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c33589afe28807f2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1a737d7f8bfe1c86\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"03753e5ff755fae7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"fb1d617eca5bc46f\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"fdbef783032b952c\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"f4bc51372b5872bc\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"9a506f5a6ad1f788\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"fb45f6ad38898518\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"dc0a7793562458eb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"d415d6fff77f3e23\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"a0d5d8eeb1adf35e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"f5a69eca5d0abc1e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"c70ad5997bbeb6dd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"35cc4756b4e423fe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"1e1733a56d09054e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"a61ee2f1520c1fe5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"7321880e82266464\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"0d53763cbed870e5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e6d1c101ce3568aa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"e73b9fafc3a56cb0\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"a8811ef50cd76207\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"fa5e2b831cb87223\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"03d8ae9a654a4409\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"fac8d6dfece88c91\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"960292ace7f1b554\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"2bdb45e2ce1d34d9\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"e7abe55349d8ff87\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"a2fc6ae0fecff6ef\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"cc0d186d387639c0\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"24b91823c2ae6427\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"016603fabe238ecf\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"b04ea18238908e5a\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"8aee1f2aa0f91398\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"78fb353c7a10afa9\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"0445cb5d857afe42\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"0147d59c7a2f0eba\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"ed3ca23590e6cdc5\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f847133d479a0357\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"5fa0fbcf09f1e828\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"d8f7a74d379d7248\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"9dea55af5b0cd162\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"05fcdbff016f4479\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"648abc38e9a1bd6e\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"7142bb57022b9705\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"f1cb9f02f64ed8e2\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"bd5acf2cc29c9dc9\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"3f16a1e320d8fa91\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"bb81d9f669f548c0\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"451b45b694c90f5e\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"788a5caa9132a799\",\"/knowledge-medium/src/plugins/alias/index.js\":\"f326602edb1a5172\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"f32c344cf90b934d\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"d135d0d96d42979e\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"be47abab5083553c\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"64f8848cfd881095\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"626de6e4caff7726\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"db8c23fece6d140f\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"726c450ced116c3d\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"bbf71662713bf40e\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"374dd72549403a7b\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"afa0e744368f6281\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"0c759d272efa0203\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"21aa9fd2064b3164\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"aada8f832ec6ac62\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"f3764b5343b63227\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"6dda64aa54ec08ea\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"7eb64843b0b64edf\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"54a001c0d771230b\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"3c6474d2fd44649f\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"863692b9b8d81fd4\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"3946b6a084383da1\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"d2e74a2780204b39\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"5474242c2790bd7b\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"8d0d5526111290f5\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"f6b2784e20a63ece\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"dd2c958bcbc156c4\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"227db27d09862b05\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"7b563a9e3ec4da46\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"6739f6a100e51dd7\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"4885ad9ed617f1c9\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"24bb89813345ae73\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"222857450c9a854f\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"6a133a128128a642\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"c0131cce283b8187\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"1a5a2904cf15b82f\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"17b38930d84f3562\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"ea5af060dfccac1a\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"dabcdc26414ace3a\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"ff73fa2f1dffe49a\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"c372591368241cb8\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"81005d8173b809cf\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"a4ea58cdd8777cdd\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"afb215f275d70864\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"9e93250e5769ddd6\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"ede99a2951f93993\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"a7981c612de1aa5e\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"dea3dc29325abc0e\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"8b2c72a7a39085f3\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"6e21e44ca1669525\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"7db9c77c220d5fea\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"3b1c5d6b41c68bfb\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"c3d0ff3d25bf5b66\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"268942fb952a1f9a\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"77cf1f863eff50d4\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"2e806d01e53899fa\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"d40b8e81b8c8be77\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"fbbb6a04bfc51d90\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"ccaa98e94be71f8f\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"311bdd8646ea7a9b\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"a5b2f8bf6542ab29\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"125f4ebb6969a229\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"bc2cd8b43f33f8b6\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"995ff78d7857507f\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"4a5875c93d3291f8\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"d75cca34ef21f8b0\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"4334455c6a375a58\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"c7ea9e0f176dfe05\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"c5a3093100ddfef2\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"fb681ecaa5325da6\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"f7987bd26baf581c\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"9f0810c3e5c5db8b\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"67787b182efb534a\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"62a7f130a2da6cc4\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"4bee05ade8b69441\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"2f754ce67e0208d2\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"1c4e420e5da979fe\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"9f54995ec8c0571f\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"ce335e6355a05e8e\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"6fd44308d37d3a8c\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"845aece36c58a5c2\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"3fe2b6b598cacf84\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"f61ccce9de411f49\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"6e08f8a5bae42205\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"716092a4b7012c4b\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"1413c02d5d880a6d\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"66281eb066411d20\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"51fda763d1426725\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"07a86078643d7eaa\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"bfdf34e87510d505\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"6f155f0d491d2781\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"276b606428781070\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"9d1aebee92468bbe\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"308cacec627e6039\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"6a8040a324445122\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"500dd6533880b1f0\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"858702389cf8ee81\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8143783cefc9f7da\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"f6a6e3f627481702\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"e206441466820237\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"3ac39f8918cdff8a\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"e706914ddd24bc6d\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"5462e1912f15236b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"1a3f451c1628fe14\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"3cf4b7aea309ecb8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"127121169623d312\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"5e0ac2288f01f33e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"416094883bbd71aa\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"9255e43d6afbdd63\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"ad3be776f625b0a0\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"dbb262c1ea75f0f8\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"f3d2a7d4818cb341\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"d1b0c1ccaca42bfb\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"861b58a2bea18af1\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"6f8cc002dcee8462\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"0b51e5ae7f7dc102\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"c0a0bd8a4893574f\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"afd1d2040a6fff17\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"e8328823a77dd1f8\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"3dcb592375b3b125\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"798b85965983afbe\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"a459fdba8675e3c5\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"bdef5944313f7401\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"b6ca5dbb824d8165\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"701047bc122bc3cf\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"48587cec1b291dd0\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"ce0251fda9c94071\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"98244d631c6119f7\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"17c570977310870b\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"1855373e5319bffd\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"bb29d95310e31feb\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"cb4dc635567e5171\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"831b64e11abb6b5c\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"1f2f29c2b3076f3d\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"2a96a9b919c48e2e\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"d006fe9a63eb8e10\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"37f7b588d5006bbf\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"7a57483a6dbb82c2\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"78a9e3a586984c5d\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"77ee5ab8682df6c6\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"ced0ba14f5eed54b\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5ddc41180d8f1b3f\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b35b797dcd7d0a84\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"c1ecbfe9d643ef19\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"7240ef1adefde434\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"47358a3aefa44bb8\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"9116b66bb911764e\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"48e9564e6bed9e21\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"a9498b866696658f\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"4b3e720c852e9750\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"7e97cec3169eb493\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"02f5c94f42d35378\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"3fb3f03725d405cd\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"959d09ac70c2873d\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"b95e9a9c448dd46c\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"174d78ae0a248606\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"3b8c797127b0ab5c\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"3293c8660803959c\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"77d8bef3262c9bf3\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"e87078d8083ae26a\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"72a209246ab5509b\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"274203efc1a95859\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"1aa9cfcd8174f4aa\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"4caa00703f2214f4\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"5160927d1020254c\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"20030dd9dc14e5eb\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"6a05f219053a1317\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"2293638ec7062d53\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"190be9ce653fd7b5\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"c882066668a77732\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"ab54be9ac9524e06\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"47adaa0a1e7d19ee\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"9a74589338282317\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"4a4a4d19b1fc689d\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"e4cb70f1fc850976\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"96ad3101f25eca74\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"f524b82269bc3a16\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"d77bd8623ba1413f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"21c899a1256916cb\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"1e9bad451e2d2562\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"fbdcad0ff131ffb8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"2a4f38d7b9560f49\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"fba5fdcc17f25388\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"ec01bc2c8c4b42f6\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d3433b9f5c225143\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"18df9958c967aae4\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"3d6c1b2ba82f5ca4\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"b566b47266900f6b\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"34a97a1d3bbaefbb\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"2ec30e4979f2cf7f\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"24729356b3ff24f7\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"c0dcb2926811903f\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"67c435dfbbb7d67b\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"d23c62d5fd3916b8\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"bb52308ec0ed6110\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"ebbc8dfba72b4f05\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"add2ec25fe8aadc1\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"4a09b4c3c14227bb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"a4f5ae51843f3f04\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"a30c53268314bb18\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"da404c94179bbc65\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"e4d7df6f7f83019b\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"98ca112082c31b62\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"553dc085bccfa216\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"5f151385f568ab01\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"d2c36df51271b0e5\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"8a43573725a32721\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"dbc431024c587f07\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"6fe8c743999de219\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"23bf786c38555ce4\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"7d11c7694afd7a8e\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"2998adaf9449fbd8\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"11b417fcb93c3c09\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"74b987243cf90c30\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"9377ca20d82cec7f\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"b0bbc0da50fc4b12\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"af346aa5316bc3fc\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"778c8be347df316d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"18ef0606acd8cd67\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"eae5238ff76fc857\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"78b58d41e69137d8\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"d22ae17dc3472736\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"46a3198a20ee305e\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"4d0947a3e1131b0f\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"c6212079ad3f96c0\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"b55edd0554bf4e06\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"09cc8a4dfb130590\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"67f03a8a7301a9c8\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"9995ff9f78372b3a\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"f0476263941cf453\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7362d713a0997645\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"ea5b322545adb1b2\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"26290a1272f8999c\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"64d3d972fcdcb8aa\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"65d84992bd30a228\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"832f76d90c126ad9\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"9b75648934b2bf37\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"f0b10120c88f2083\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"2264ad84e08c8b34\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"53009f12c1099ca3\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"5bd4c672057fd850\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"2f38691455f2f90f\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f1c489015f47e1da\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"83fe67a7b27e7c14\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"8074b88898d570b7\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"396bf7b1b9099d09\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"4017ecef1c3cc229\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"05bbd5ecfc9a719c\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"b37860947ff9fbe9\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"00c4fbc9dd11ee13\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"d903c6c377345ed6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"030367d9afb1af05\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"4af12bec585419df\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"203accbd0e42283b\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"5beb70b85c7e3c4a\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"1276e9ba65b32480\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"8614fffb103eed23\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"9770ad6a7d1446c5\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"d34895cf237ee538\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"3d5b6520f60062f3\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"96087801a41ab482\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"807c5a7d5f75c55e\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"a0e1ae37da05a02e\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"800a468ff6370404\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"703dbfc0def8f0e4\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"0e384025afe297c9\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"970bb34c40f3687c\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"a69bfae9cadb2003\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"c89270e9534deb31\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"cf89d3b2b1abbca1\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"c18c6e44debae219\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"07b359334ef59d71\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"7383a7b589ad036a\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"3c892968a95f1042\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"333d136290c5fd32\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"e7ca52c382469dc4\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"bb1698cbb619fda7\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"fe377d3b19c5097a\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"79a79b58f56cfdc8\",\"/knowledge-medium/src/plugins/geo/index.js\":\"4646f0317ff8ed41\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"e6ed85dee3120aed\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"6e971878e80ef0e5\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"415c37c0c555036b\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"a28f8771bb46a3f0\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"5761ee3a9304aec6\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"1cf73fc52fdd571e\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"db403e97f2a9dfb0\",\"/knowledge-medium/src/plugins/geo/query.js\":\"2fa8291f578237fc\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"0e12ead77d1c697f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"eb83977176bee19c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"b53758b46290b877\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"417bf3e0bc2a1159\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"49e9fb35717f4626\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"fbb0586f5974e63b\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"de651538325fe2d8\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"ef69256a6cc5e23a\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"bccfbc6936eb8933\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"aaa478e4b5414a3e\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"d89e60abc7297c7f\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"3895e1025d4453a5\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1e32ab9640a2f99e\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"738f4332e8d4c21d\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"c88eb2a60ce58e7e\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"e05835da226213a8\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"0604e709d8953e4d\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"7d9de66fcc3640e9\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"9af03511e6411326\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"0b01e1a3dcd7f4fd\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"2decab19d7fdd157\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"a393148fa459087f\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"f17b26d6b26757c9\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"74c3d7aab4bd8a97\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"1548cca2d97a5b09\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"fd2bb8d775abd9a0\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"75f57bd158a80e1a\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"969366a42412b587\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"47df58e78717e0fe\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"471a45f0dbf153be\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"e2a6d62ac68fec19\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"c17b64cf8e811d7e\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"9a9f3b81dac7f2fe\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"c2b0c41fefd0459a\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"c88ee44908d7455f\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"f8696f459c57b8fc\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"bf45bd75d23ab454\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"92793e117591ecf5\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"639760f1a43809d6\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"15122b24b9edaaa5\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"c3300b884e8dbab6\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"2c4d2923dfe34c87\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"bf8b18f3cd55faf1\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"a7769457385cac22\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"1c1c64862179c83f\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"e01efa816ac084eb\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"a2ebec26d4517564\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"dc80144fce891e60\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"9a73f2d15f2b2af4\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"914f19a61d21174e\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"e14196385a898b1f\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"7a33e24ca5e37211\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"f025f440ff014af0\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"6b65da4bddf98e96\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"ef9cd2b2727be79f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"de6a1f6bc4390be2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"e4b004b10fec4ff0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"64f251799b1d4428\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"2270c810e3208f28\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"0877d762f9f795f5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"937da00670b137c2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"01554b7a5f49e408\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"615898618f329ff9\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"b9663c58f88995ba\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"b62cfa47299b0fd9\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"0c043eff67de7900\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"522669de759fb159\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"8e06590b5ea6c9c0\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"1e278dcd50067713\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"124d3cdb9bccf632\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"03e2486714e56f00\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"2e8eda7c8cc8cc32\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"cc3e5ae848815087\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"0b084e6ed60382cf\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"d56159c9e7edff45\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"1f2733cdb7204948\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"d3753a333708b80c\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"54f2da8727861c0c\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"547c09f985b82a4b\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"01eaf4e9be43f522\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"0859c00ff61d4fe5\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"05023fb769523ae6\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"4422a56b6575284b\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"fde1c7d876215690\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"11297f9a1c8dd730\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"15d1773a09f3e5f8\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"1fdf47d77eb2db06\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"a63162da2174e3c7\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"2503253c174b4592\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"2bf1284d6a799d68\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"a96f619b3b2e8c65\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"18f741df5bf47731\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"d7f270feecb3617c\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"24ede42359e37403\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"85431f033dde97ce\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"09e471651120d433\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"093f4d127ec8b67e\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"3bea2b7720bf63c8\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"f322ef2884d5982b\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"5ba0feb1d1ecac56\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"02f1dd173fc1b8a9\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"510be74463e40025\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"9a2c83692db26fa8\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"ad887b8e2b5c5b04\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ba15c369662bfa09\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"3b110746fb3b8e68\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"4b0c45e5468e6cf5\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"0e15492f91f1036d\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"a943a8b73c38deb5\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"9f758148fcc7534d\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"218df7db9e12ed7a\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"4a88e2dd02c1ca4e\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"0eb1c7294221b419\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"d160a65f6239d0d1\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"559cd23eff4b457a\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"e8542607cd9cbbc4\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"2ab33c80b850c420\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2e4d614a7603cd26\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"37442a271941dd0e\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"2d0a0528f28f3695\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"7235f9a5da683494\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"a5dab1951b52b521\",\"/knowledge-medium/src/plugins/recents/index.js\":\"5d3debe3c7a4bd4e\",\"/knowledge-medium/src/plugins/recents/target.js\":\"3ee6f7dea8de7971\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"bc0811a0f1c32fd5\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"053752ea8f686788\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"039f600c4f3aec8d\",\"/knowledge-medium/src/plugins/references/index.js\":\"973b8e54518e665a\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"eb435b70ecf8fe5a\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"2cd7466ed9844c77\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"b15f2eb4c4f7970b\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"f622ccdadb07a2cd\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"da4669f9bf6bd59d\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"fd707e133cb06b65\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"fc3edc448fba6fee\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"009da3c896310650\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"ca6f2cf2064a8b45\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"401277868a507952\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"9a9de631b8c25014\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"602238ed68e7fbbf\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"8b80e44c8ff20544\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"09cd700a40eb3782\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"f9a401b944d48d34\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"47dc28b052196dee\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"969305de2881df2c\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"cf8a73c581060716\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"d9ceeeaea0d97e88\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"8efc031483b385d3\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"2e18d20b8bb4aeec\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"a712f56083261a34\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"2a62ea365fea7800\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"a6b08fd7dfc33396\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"7d547de3e2a27ce0\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"863755bb532761ce\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"5247b6d8c48e0e86\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"31a2e509f1ab1e6b\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"2693342b7bec4b47\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"7f68c3338495d8de\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"d9596bf9e903f907\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"89e9322ce7856f5a\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"119f7aff81273f8a\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"465f69259fddbe8b\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"d64632bcff377d8d\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"6046dcfd44cac41b\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"c90bac290738947f\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"108f11f45f1c5df9\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"9fb591f65a5cfbd0\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"0f3a0e0e7ce510bb\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"b8baa1d22a7c8168\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"e6aed2dfc86d2954\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"1f6e2bd2f685c084\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"f3675f34f6898998\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"c6e0fd6ccf7d9171\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"a1d962249bd3bb1a\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"1c645f002d5db309\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"bdf8089af64eb8be\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"be694d0c32fec522\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"11c922454ef913f0\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"228735ac5bccfdc9\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"025f581c888e6169\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"a5ef835f584c8c00\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"708459f1d255409d\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"a4aef2537b8ffec7\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"b5d2d628a802d3ad\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"efd29dacd10490ef\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"dfddc2dc7c1122f6\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"5f8f30147ae268e6\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f82bcb83c5a28640\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"53198866cc2b3eef\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"9b8fcc0e98d4b226\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"0c38bb93b4298345\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"fddd027885e1b99b\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"0bee8ae1d89b06f0\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"0f9b585bb9bf44a2\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"e67e1198eed78ca8\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"7a5aacdca31ceb7d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"82a3c9350ea76f3e\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c2333c10ea499c04\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"8dc3084baf9b85de\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"72ae03b9ce89ca70\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"690e13468fcdd640\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"b6d6861835d97382\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"9a612763882247a2\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"3a9d85ecf9b74d20\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"881eb8e017b04aae\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"06e726f4ca460661\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"3b2c52dd97b3c3e6\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"4e2553669832b4a4\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"3621104a48619b8d\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"8e547bd625630c7a\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"62d96d29b4f64bdd\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"0b49eb187df073bd\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"07280e2a473acd16\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"3dd20edc8f8b15e7\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"83e392a9c06bc629\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"7ce568e7af3a408e\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"fff0621c803cfc26\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"b62298e7f3323b55\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"cf73bbd0c94fbf5f\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"e1394a609bb320fe\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"9adc93f70abe69f2\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"1ca5ef05ae6ebba4\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"56d66312bde14f8e\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"738c526fdb920795\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"b2d17af2bee1762d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"31810f46d09aca18\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"0bedd8a14d9cee9e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"b341e5c52d882161\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"c44d427c569bf848\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"41993e9c487491cb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"79adf7518472274a\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"195e8266166dc0f1\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"cbec07b4ae754924\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"43748c3f672f9f88\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"0f1e8d1fb209a64f\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"68b041187bef8807\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"c0893852894af75e\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"d75668758d16b17b\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"808490ad2f94e2fd\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"23b634c1c2a94978\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"befd18502e9d81c5\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"a5acaab2137ad91a\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"daa823f0f57c5bc5\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"7876f51cfc33d7a1\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"ba1732d80a229529\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"bb01508bec537d7d\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"fb4d4ae76fc45ccf\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"f13e405a44d1cf6b\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"08cb9779ef11280c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"c33b2aacfd3907b6\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"dbfb4747dfa10ecd\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"a8261db7f34a7db4\",\"/knowledge-medium/src/plugins/tables/index.js\":\"3fb31d985c61cd66\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"b9d42973957777b2\",\"/knowledge-medium/src/plugins/tables/model.js\":\"4319495a82086b54\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"16b6c0ed1f1f144f\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"52865a11a0b16fe0\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"dd53121993a0beed\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"1b4249d245dcc344\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"4580247eff2bef8c\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"0844a6f16c3b9878\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"0f5b1805ab9c48b6\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"2c24be1fa46f0531\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"9143c9f991f02ac7\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"ec229f9e1818f176\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"a8588896b3dd0b59\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"24d4831f9cb9af3e\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"8c3f038ac025a1a9\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"d9aef290aa3f9493\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"7473fa3d9f07a34a\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"129daf3edbdcb8e9\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"3dba9081b1480857\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"d0bba258d798d974\",\"/knowledge-medium/src/plugins/todo/index.js\":\"fe8c4796dcb0dcf9\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"98d10d93048e4905\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"71844c3661285e43\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"d5ad3eb73f61db6e\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"c1b45030e23e50e2\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"a46d733ea9542c15\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"c57b4a634fe455b3\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"fee5cf8b20d62a80\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"b7a7edebaefed563\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"f952dade70e10cc4\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"9d23871ab1469632\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"7f3595305f0ff133\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"def14c107620cb22\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"1dda1276d5cbd957\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"6112e551d430a848\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"221577bc09e3d094\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"038e31ca004cdca9\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"555b6e88a73262bf\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"d60847aade746994\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"667a646355f6be55\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"56f0825485125342\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"5a040c1960dce167\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4171e6b9caea5d19\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"40530d7e03a89324\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"fac4b054dc86e8db\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"91c45a3cce0573ee\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"ccb04c2ad781fbf7\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"6579001b09eadc64\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"007d148635bfe59e\",\"/knowledge-medium/src/registerServiceWorker.js\":\"f5316101c58eb13b\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"43c8afeb760bbff7\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"e323fceba76316da\",\"/knowledge-medium/src/services/authStorage.js\":\"fb1359840a64f8a3\",\"/knowledge-medium/src/services/powersync.js\":\"c20c59cc758002f9\",\"/knowledge-medium/src/services/supabase.js\":\"55fe0daaa52cbd21\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"01b502168f40e4af\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"3019c432df105939\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"e03961984a543042\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"0739169a26ba385a\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"f9f149afd51d7c0b\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"2cbbb2425ca94a37\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"cd4f5cf56a1e557e\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"843fcf6aa8c27ffb\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"800b0620c2494152\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"65236bc21f084306\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"817740964ef769b0\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"5028ffb33a9c0f94\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"ff980563d73fe1c0\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"cee216a17321f7f1\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"3c876c22ae801fe7\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"915197de2450530b\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"d481c427c1419ccd\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"fd8ff4a7c482bc13\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"8272fdb511750ef0\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"ef3ba8624be06a85\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"33aa3a277aca8548\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"872527357aaae8c1\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"056099711078e0ce\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"13653156e85081c0\",\"/knowledge-medium/src/shortcuts/types.js\":\"d6eb0e649fd3e3c9\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"44494452148a291e\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"23aeb551643efeec\",\"/knowledge-medium/src/shortcuts/utils.js\":\"ce1e111ba11a636f\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"fb56c14bcc7326ef\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"59eca848be44c665\",\"/knowledge-medium/src/sync/byteTransform.js\":\"7be084c49fa07e15\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"8a47d66c4ff20287\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"4864e7710b4147fb\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"b8959e99ed667d6a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"11ea08d1bb424104\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"b2a986d679891229\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"eab298d673ad70a6\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"47e4970a1e23dbea\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"665c6da9d2938d8e\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"82fb8961da0417c1\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"55b7e8a404197457\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"d97e0217ed103db2\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"9d9a67dafd077996\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"0c9b9e2b6204093d\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"1a176d76a24a04d6\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"af0934b2e8744b2d\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"9234422caca93caa\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"5ab539a80b076a1a\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"0f9c2a1df455fc8f\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"381d137552f85607\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"0e71309bdc20b3df\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"7bfe052bab1187d5\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"d003e7865330e15e\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"45346bfc404f5f67\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"5d3d48e384ca9f5f\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"43f6be1878edbebe\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"2083ab1886959446\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"ba4d9742f5a4af39\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"0127a8b1427b6e3d\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"29db50475deed16d\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"14d263ee0c9ad10f\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"857333007a411096\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"ea295de905248f89\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"01cd2f448d55720b\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"3d65e85b793601aa\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"bd04ee12a096a339\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"ac09dd5536aae06b\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ca88e4f78d7a81a3\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"66fcf05ba9e39805\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"f37d01413e070f77\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"a800c5003433da62\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"c3cbeb9a0db28a65\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"953ac775d8f3e401\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"0c4aec1e3c087aa9\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"ca8945fb20d4b08d\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"03fecbe7379edaf0\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"1570d692dc4f3b42\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"f84959209ecb2b4c\",\"/knowledge-medium/src/sync/transform.js\":\"0b6a8209f156a9e6\",\"/knowledge-medium/src/themeBootDefaults.js\":\"3c55bc5a240d6e4e\",\"/knowledge-medium/src/types.js\":\"c827f9878d1abc7d\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"1c3c2f8976ce559f\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"acb9da29493c3754\",\"/knowledge-medium/src/utils/array.js\":\"03c47c4dbf71ee39\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"6c54a571fae27dab\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"58ca59b470bd0be4\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"3cc375542e0ed0f9\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"0ae5db217137863e\",\"/knowledge-medium/src/utils/callbackSet.js\":\"2df580e9bdcaa2c0\",\"/knowledge-medium/src/utils/clientId.js\":\"d94716445fdf6b18\",\"/knowledge-medium/src/utils/codemirror.js\":\"72f423039ad8014f\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e26bf08d80a8cef2\",\"/knowledge-medium/src/utils/copy.js\":\"969b1b6b7a1a51ec\",\"/knowledge-medium/src/utils/dailyPage.js\":\"5c9ca9251e8e9bde\",\"/knowledge-medium/src/utils/dbForensics.js\":\"18b71e361f229550\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"9f59c5146e1c8024\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"883986e778e2b9f3\",\"/knowledge-medium/src/utils/dialogs.js\":\"62dfa02c30634f98\",\"/knowledge-medium/src/utils/dom.js\":\"a15260b4049fb271\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"effdd77e54181283\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"7580a9acc129d7b4\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"dbdd5c9d6df31382\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"9abefe42b3e0809c\",\"/knowledge-medium/src/utils/flipSlide.js\":\"772066900197cb57\",\"/knowledge-medium/src/utils/fnv1a.js\":\"a59954459469658b\",\"/knowledge-medium/src/utils/formatBytes.js\":\"aa9e7bd2184c6c68\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"ed938cecb59ab645\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"21ee31f92e025c92\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"4c1006dcef4af776\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"0b4a7a2a612bd282\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"a08db65e1a4d118e\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"66b2005cca47dba9\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"e45aa798b829d9b8\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"dfc38f7003e91452\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"be36a3cad105f848\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"bea8feaf8862f18a\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"17e7e44937edbd5e\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"f3bd802c73d265a7\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"7dafa7f26cdd6ccb\",\"/knowledge-medium/src/utils/markdownParser.js\":\"4edf4c9d4a87adc0\",\"/knowledge-medium/src/utils/memoize.js\":\"2657b8630141cf85\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"b08bd81f8cd398ab\",\"/knowledge-medium/src/utils/nameList.js\":\"991a45b86843f04c\",\"/knowledge-medium/src/utils/navigation.js\":\"5200e49cc99f157e\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"563a4d7a90c001fe\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"8097e33a46b08674\",\"/knowledge-medium/src/utils/panelClearance.js\":\"80589eb437be26af\",\"/knowledge-medium/src/utils/panelHistory.js\":\"2c5d2a9b48612fcd\",\"/knowledge-medium/src/utils/panelLanes.js\":\"2915dab1286091f3\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"a81fe2a5a440a824\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"82bb13913632ec21\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"b72b66f970df0fa6\",\"/knowledge-medium/src/utils/platform.js\":\"56344b2258ca6f25\",\"/knowledge-medium/src/utils/pluralize.js\":\"7aba49974bbd5551\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"01fc89332bbebda9\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"4054b6e24990530e\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"30bf53e87dd825dc\",\"/knowledge-medium/src/utils/react.js\":\"8565c5cab3bcb3f9\",\"/knowledge-medium/src/utils/relativeDate.js\":\"da0b8489dfbd7f75\",\"/knowledge-medium/src/utils/relativeTime.js\":\"1f127bbac93c639e\",\"/knowledge-medium/src/utils/renderScope.js\":\"a95347cd0e82933e\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"cecbce0d585aaf36\",\"/knowledge-medium/src/utils/routing.js\":\"5a5f26970fc1958c\",\"/knowledge-medium/src/utils/safeMode.js\":\"f05667c565b25d10\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"f016ccd9d275989d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"d9f8382cf165bf20\",\"/knowledge-medium/src/utils/selection.js\":\"9ee32a8ae95a0187\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"54a2265a29c547fb\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"236a688ce4cdaf2d\",\"/knowledge-medium/src/utils/state.js\":\"e8ab89da6c535c10\",\"/knowledge-medium/src/utils/string.js\":\"e69430f2f88b38ef\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"8d354fda3b5bf30c\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"acaf231b9d105fc7\",\"/knowledge-medium/src/utils/toast.js\":\"6fe29024577ae7c1\",\"/knowledge-medium/src/utils/toggleStore.js\":\"3258881139aa6f6b\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"e7afc20f477afe2f\",\"/knowledge-medium/src/utils/userActivity.js\":\"9f4da2c9d3a13a77\",\"/knowledge-medium/src/utils/viewTransition.js\":\"620c7ea24e95711b\",\"/knowledge-medium/src/utils/viewport.js\":\"e529a26a6d0d57ca\",\"/knowledge-medium/src/utils/webLock.js\":\"6b9c7c7bd49e0e53\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"a25a156070372d89\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"50a481be5dc97c2b\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"d82fc8b93db8ef1f\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"bb3d569c2f16ffc4\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"eec88521b153d61b\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"b194f537a0f7a0df\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"45c27ab9aa00b396\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"c1e6a5979b4e7970\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"b2264cf7ce45c26f\",\"/knowledge-medium/src/vendor/react-dom.js\":\"da2ae7d711b3ac81\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"2b48da47c3383e4e\",\"/knowledge-medium/src/vendor/react.js\":\"cc510c30c6fcc0c0\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

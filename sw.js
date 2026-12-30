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
		buildId: "d58d8cef75d5-1820dfe2",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"b8707a8a69b3475c\",\"/knowledge-medium/index.html\":\"b8707a8a69b3475c\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CbCMlb0c.js\":\"36bf88adfb4b9b7f\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"ba9c19618df98907\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BRQI7a5C.js\":\"3eb480d2821eb9d2\",\"/knowledge-medium/chunks/FacadeVFS-B8LtHdgq.js\":\"7414a9faa07309a4\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DieMYkZY.js\":\"ab41421c560e7034\",\"/knowledge-medium/chunks/MemoryVFS-Dk9eFV4F.js\":\"edbfe4eb432ed624\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-21vL0aTS.js\":\"f530a2d3f92098be\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS--pNGiVK0.js\":\"052cb2143eec4d8f\",\"/knowledge-medium/chunks/Preview-59Vqqk_V.js\":\"8408135fad4f45f2\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-Ck8aV49d.js\":\"9c717861b844b3fd\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-COQloa5l.js\":\"90bbe430c7ecce74\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-CsAwWm9R.js\":\"378100c901f73482\",\"/knowledge-medium/chunks/freezeExtensionImports-D9rYJVSE.js\":\"4c5b092d97420f42\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BgjS29ar.js\":\"b696a9ea810f20a6\",\"/knowledge-medium/chunks/react-Bhb1pfsj.js\":\"07285e821a76d38f\",\"/knowledge-medium/chunks/react-BnuTKDRD.js\":\"677f29cccae30620\",\"/knowledge-medium/chunks/react-C5pyNr1N.js\":\"52e4b3cd0488e601\",\"/knowledge-medium/chunks/react-CCC8CJr5.js\":\"d6e58e15bc3de85d\",\"/knowledge-medium/chunks/react-DoPd_4bo.js\":\"91c28d65edecebc9\",\"/knowledge-medium/chunks/react-DxtBdn5c.js\":\"b15785b1e58d4434\",\"/knowledge-medium/chunks/react-XIO3MCYi.js\":\"3b11bcc1ef8dfd52\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-0O-EAz_Q.js\":\"4c5ab9f6a7a77437\",\"/knowledge-medium/chunks/react-dom-server.browser.production-iZEbiA8M.js\":\"d9a9754b875a8655\",\"/knowledge-medium/chunks/react-dom-server.edge.production-C3UWC_RM.js\":\"f934dc4b73137476\",\"/knowledge-medium/chunks/server.browser-CCiDgJ16.js\":\"d2e70708e6c95f61\",\"/knowledge-medium/chunks/textarea-DP_yKcza.js\":\"8a7482eb1492cba4\",\"/knowledge-medium/chunks/ui-BJTlG9s7.js\":\"988e7569914b0581\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"6849f08cb638e7aa\",\"/knowledge-medium/src/appUpdate.js\":\"c106261cdd371800\",\"/knowledge-medium/src/appVersion.js\":\"b9f0cb4f8539eff4\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"1ce3f137d32a17dd\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"0b03b8000cc64629\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"c82bbf54516d43fb\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"92bd49509e1bde98\",\"/knowledge-medium/src/components/BlockComponent.js\":\"9e90f392cd37ee05\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"cf6bfc124ef2672c\",\"/knowledge-medium/src/components/BlockEditor.js\":\"c9605637eebe555f\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"31a54d389ddf76ea\",\"/knowledge-medium/src/components/BlockProperties.js\":\"7c57e1893b07b8bd\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"b131e9e8998b039c\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"4d9963bd57865b58\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"870ded6a8533d183\",\"/knowledge-medium/src/components/DividerHandle.js\":\"20b32f24a4438a9e\",\"/knowledge-medium/src/components/DraftEditor.js\":\"baeb1a3eea81c3fa\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"89226b3a5833f74c\",\"/knowledge-medium/src/components/GutterPill.js\":\"14e821aa9fcd2d09\",\"/knowledge-medium/src/components/Header.js\":\"520902b7b5db3eef\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"711a36fbb60ff701\",\"/knowledge-medium/src/components/Login.js\":\"d1aac9f38d45ee6b\",\"/knowledge-medium/src/components/SourceReview.js\":\"a6cb2480d3432cbd\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"50aee90cd24ce604\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"e7adcd578f997cd4\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"c5cbd600c62b0d5a\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"1ed6cb4df994917c\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a5fdfe2cb2b26dcb\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"a214f250d9e78633\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"2cbf794b51955898\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"df5f89cfbc9c7e87\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"d51556d1bfaebf53\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"8a5e5168a8283f50\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"e1e02a0c068bfee9\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"7dfcfd7c3ec3f8fb\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"c15684ea415ac4c0\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"39ad29d280f74da7\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"6fec207c684f1c77\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"ed9ef49f918d2f28\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"7c1e9c7fb3859019\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"ca278b4eecf5ba4c\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"6c365e326db62b08\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"1272c269e1c1da08\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"1eca47979f540365\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"0c501276e82f67c7\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"069579804476f47a\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"82b2e4cf7822d784\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"9b7baa273b58b5c8\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"ba0cebc9e1c16af4\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"9e9d53bdc12d7b23\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"04a50f4e006c8790\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"d796e0df35b8668f\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"27731ee47ab9a335\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"cc894ea25c634934\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"46a2c4bba9309a67\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"88f0b999ae0bf575\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"258305163b3d4e72\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"a7065eeec8afbd15\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"9ea1c393c73c1bd7\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"e5bb13578a47c8fc\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"a67313ab2b1c8a7d\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"ef6f2273435b5227\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"73ac8d459dd24391\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"34027a3f1f413cb9\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"44084fda225b65d8\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"23e09da657b248e1\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"183452d117c40b4a\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"34c405da772a2a60\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"9103bf46e5c0f932\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"bf4925fbb8acb25a\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"c5a787b3b47f6cae\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"74aaf49239b1f0a9\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"654a53d88e234140\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"9b436299f9587928\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"b46bc60b06376b09\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"b715ec965dfb3ff6\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"3f6caa96aced09a0\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"f42b939b0699fb59\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"0d71b4b92af66ebb\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"ecdb74f9e1ed7c9d\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"2840f252eaf15b2a\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"799abeb004666f2f\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"4ea522451cb702e5\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"7ef6beaefd0a280a\",\"/knowledge-medium/src/components/ui/button.js\":\"ce9087667fd82c9c\",\"/knowledge-medium/src/components/ui/card.js\":\"b53d3d4e4710cd3e\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"68e820b89f1321a1\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"e8ca2e4dd11d67e9\",\"/knowledge-medium/src/components/ui/command.js\":\"145258b3c07d555d\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"c1752389676ea979\",\"/knowledge-medium/src/components/ui/dialog.js\":\"dd208e19640b7202\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"3cf50a6ecdd4b407\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"09c17a711eb00229\",\"/knowledge-medium/src/components/ui/index.js\":\"83a5a4382681a08c\",\"/knowledge-medium/src/components/ui/input.js\":\"c46290e55c68a838\",\"/knowledge-medium/src/components/ui/kbd.js\":\"063d773cd52c38aa\",\"/knowledge-medium/src/components/ui/label.js\":\"aeedbd568b2eb987\",\"/knowledge-medium/src/components/ui/textarea.js\":\"f284e73b91972ab9\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"5503ae625add91b5\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"dfac0e8d530fca49\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"5f115494220c51a8\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"a8c338238418a5e4\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"5003fc57f3b5fcb7\",\"/knowledge-medium/src/components/util/error.js\":\"82cb6963e15de0cd\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"56aecddd45cfbd1e\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"59b4d25adfc5630b\",\"/knowledge-medium/src/components/util/suspense.js\":\"1125372d0e13f7bd\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"a2a58eea62a0d4f4\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"fdc81a857eb4d609\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"92d0ed28b814955d\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"95bbbac6ced2dc44\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"d7917cc7681b9b68\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f118d423237eee79\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"ef6ae0aa3c80a1fe\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"8483662892342d78\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"b263941203680003\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"d6300dbbf0d26d28\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"a60bb0478e012f96\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"c09438ba7d6489fb\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"5bc20b5e2f915013\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"d3899a94087aa823\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"58519363bd0db552\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a39e152eb0a97f5f\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"18c9e6a2a152191d\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"317cc74c381d75ea\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"b44b7fbf9b0da4e9\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"996da5aea464285d\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"2d211846cf9bcc96\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"f508ea0a53a41d24\",\"/knowledge-medium/src/context/block.js\":\"ca9f367ffc309607\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"31569e0599b9a031\",\"/knowledge-medium/src/context/panelControls.js\":\"78c0ff0dcf878111\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"7bee21ccb79d128d\",\"/knowledge-medium/src/context/repo.js\":\"038c04e0eb136a51\",\"/knowledge-medium/src/data/aliasClaim.js\":\"604f15f45ae54bfd\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"cb64fe1e5ddff2c0\",\"/knowledge-medium/src/data/api/blockData.js\":\"4818c43226cc1acf\",\"/knowledge-medium/src/data/api/blockType.js\":\"b5ba5ba8ec416fa8\",\"/knowledge-medium/src/data/api/changeScope.js\":\"2f415a5a9b6c0b26\",\"/knowledge-medium/src/data/api/codecs.js\":\"bafaa94f31156caf\",\"/knowledge-medium/src/data/api/derivedData.js\":\"45c653ee3155feab\",\"/knowledge-medium/src/data/api/errors.js\":\"d10e75bbb63630e5\",\"/knowledge-medium/src/data/api/events.js\":\"bda3b5cd3a7d8c15\",\"/knowledge-medium/src/data/api/handle.js\":\"b2ca6fa7ee71de38\",\"/knowledge-medium/src/data/api/index.js\":\"b7516a2d217a1c3d\",\"/knowledge-medium/src/data/api/mutator.js\":\"0bd04d8e2b6f4a8d\",\"/knowledge-medium/src/data/api/processor.js\":\"a4bd3c7b667736cc\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"b6cde7e5bf9d734d\",\"/knowledge-medium/src/data/api/query.js\":\"2eaf719bf8522b15\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"fcf5e18e985a4590\",\"/knowledge-medium/src/data/api/schema.js\":\"b2ca6fa7ee71de38\",\"/knowledge-medium/src/data/api/tx.js\":\"b2ca6fa7ee71de38\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"261f670fa48121ec\",\"/knowledge-medium/src/data/api/user.js\":\"affc19a4af1fc71e\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"53e0131a350125be\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"330dbb5372665643\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"90aac69ccbd8eeb8\",\"/knowledge-medium/src/data/block.js\":\"ac9336a096781771\",\"/knowledge-medium/src/data/blockCache.js\":\"48eb96f8811ffbee\",\"/knowledge-medium/src/data/blockId.js\":\"24e0b4b5400e4565\",\"/knowledge-medium/src/data/blockLiveness.js\":\"99138c68eaa54c90\",\"/knowledge-medium/src/data/blockMerge.js\":\"4fdf6b74f26b0898\",\"/knowledge-medium/src/data/blockSchema.js\":\"c1a85f02571b9576\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"86507f95650b33bb\",\"/knowledge-medium/src/data/blockTypes.js\":\"0eb64f199f4401cd\",\"/knowledge-medium/src/data/childrenView.js\":\"1c24c891c1635636\",\"/knowledge-medium/src/data/clientContext.js\":\"4f5d7d72aebb2df9\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"5420a3deaf9b9853\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"a5084ede4379b217\",\"/knowledge-medium/src/data/derivedIds.js\":\"55e1e0abecc755c7\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"53804d3d4e283c2b\",\"/knowledge-medium/src/data/facetBridge.js\":\"776682ca04780df0\",\"/knowledge-medium/src/data/facets.js\":\"68cd659683cfd6a1\",\"/knowledge-medium/src/data/globalState.js\":\"40044e37e5db596e\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"636385d5a170fad0\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"3df240ae0e15d865\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"a0dc4ff1fef14db3\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"ff2e28399b9d4083\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"06785de8ea78f5cc\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"0e45b4dd8da68ce2\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"af3397e977e872cd\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"f43b4c7d1aaa9098\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"d541442a9e88ba8c\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"112931786631dc4f\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"8ac611dbe4f7ee11\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"ec66a8d94cfc77a4\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"5e27a7a0279c1879\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"1c91548069e687b5\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"3be52d5536f68021\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"3c6edeb652d7e9c7\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"e67bb07d27263ce2\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"292e0ce556758180\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"4c3a261343693cf9\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"1814da98597b15e8\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"c0888ca2b18a848c\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"14f446edbea64167\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"91dfbb5afa729664\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"9d02994acbe63fc0\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"6a7e1a372e058e64\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"82826150a0531ce3\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0906a7e523be0ca7\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"411678cb1c91041b\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"baf4a2987beedc60\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"f24496dc3affcdfb\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"5b9317edb96e8dda\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"782dc4c8f9c0173b\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"6080941e4af52ca2\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"85f8c9dffeb55369\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"adca1dbf468e83b8\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"eadbf6a871bf6d78\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"3d2f562d472463e2\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"49e278bd0d5be5f6\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"1afd7692abc4712b\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"98663a35350e9bff\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"771856515d1c1af3\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"6f2686c00f304dfc\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"70f9927796b87295\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"4bd2d7563cada75c\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"ee7115c55dde8fd1\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"de85ea3c7edd4a49\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"ced4a223af7fc382\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"4c73baddf3b0cd65\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"52c562312acf87a4\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"823bbc5f4531fd5f\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"462781c8f42c3a5f\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"ac5c19375aa77703\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"5d58ea8670f66f52\",\"/knowledge-medium/src/data/invalidation.js\":\"6e3ce547893322e8\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"56fbeebb11dfe312\",\"/knowledge-medium/src/data/kernelPage.js\":\"c4d56f76f4aa00ae\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"645cff80b7b78fa6\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"d0286159ad262e2c\",\"/knowledge-medium/src/data/localDbStorage.js\":\"e359bc6b887590dd\",\"/knowledge-medium/src/data/localDbVfs.js\":\"1455b51451a1a13e\",\"/knowledge-medium/src/data/localSchema.js\":\"23dafbd6c5e20403\",\"/knowledge-medium/src/data/maintenance.js\":\"3a420d555a467ce1\",\"/knowledge-medium/src/data/mergeProperties.js\":\"783ced70a2eeb472\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"04705f1ae86fc0eb\",\"/knowledge-medium/src/data/migrationsPage.js\":\"4ca2ac9ae4f35475\",\"/knowledge-medium/src/data/mutators.js\":\"4c95e3b0d6f3858e\",\"/knowledge-medium/src/data/openEditorState.js\":\"aa02cc2b586959f1\",\"/knowledge-medium/src/data/orderKey.js\":\"09f989de7df6a5c5\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"15efe26916a39159\",\"/knowledge-medium/src/data/outlineSurface.js\":\"93142aa54332e6ec\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"ac043cbea7cf7143\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"039a328b36130ee1\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"867ce66499722ea5\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"a70a58989b6bf06d\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"bcba01f5e4fbe225\",\"/knowledge-medium/src/data/properties.js\":\"b84b217498d51ada\",\"/knowledge-medium/src/data/propertiesPage.js\":\"910344a48af41810\",\"/knowledge-medium/src/data/propertyChildren.js\":\"731ca12588e653ff\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"48e0e87e6468dbee\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"4878f8d70e208b18\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"ea9f148eaf69b2c4\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"d2c8af48e3dc77da\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"e0fb1a9059666051\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"f92e4de6ad6a19e8\",\"/knowledge-medium/src/data/propertySeeds.js\":\"b84d2a8e36d3bbef\",\"/knowledge-medium/src/data/recentsPage.js\":\"ead41d6c14c96e97\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"62e80bd2a973b81e\",\"/knowledge-medium/src/data/referenceBlock.js\":\"09f0fb20e92528ca\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"154d9f5e12c8906d\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"141673df04cd7158\",\"/knowledge-medium/src/data/repo.js\":\"e453ea481b92e13c\",\"/knowledge-medium/src/data/repoProvider.js\":\"5453a2c5c0c98a03\",\"/knowledge-medium/src/data/rowProperty.js\":\"e09d7c042a5cc14c\",\"/knowledge-medium/src/data/searchFilter.js\":\"07d21262404a2885\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"40e09b1d1aa061ef\",\"/knowledge-medium/src/data/stateBlocks.js\":\"f1f90c9feea873cf\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"2fecfbac176ab374\",\"/knowledge-medium/src/data/structuralInsert.js\":\"2377338f9a75bcaf\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"d61cc0122d8a74c7\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"47c0c9d7668f986d\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"3d558f7d27f41b0a\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"411dd4208da864f4\",\"/knowledge-medium/src/data/targets.js\":\"25b4f9f7c3fe83b0\",\"/knowledge-medium/src/data/typeColors.js\":\"09a008c13c5cd046\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"bc75d38b6130db96\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"0f5c46854b76f6a1\",\"/knowledge-medium/src/data/typeExtraction.js\":\"9bc384d75546b0e8\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"3243bf3cca1d1a05\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"c792c55cc26ff092\",\"/knowledge-medium/src/data/typeSeeds.js\":\"5dad5773b9c30a2c\",\"/knowledge-medium/src/data/typeTagger.js\":\"ab2071593782e3e0\",\"/knowledge-medium/src/data/typedRecords.js\":\"509cc7c0d9370b39\",\"/knowledge-medium/src/data/typesPage.js\":\"689f949bd975a600\",\"/knowledge-medium/src/data/userPrefs.js\":\"412d69e6dd2009ad\",\"/knowledge-medium/src/data/userSchemasService.js\":\"d49aafc23686f085\",\"/knowledge-medium/src/data/userTypesService.js\":\"46e4d995297db404\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"cbe69861c5fc2535\",\"/knowledge-medium/src/data/visibleChildren.js\":\"54d5d745091f72a8\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"6d6952f3bfa629dc\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"43f6062cc5382359\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"405673b8abd5ef49\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"ecdbaf4fd2724de1\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"7d5c1eac16bf00b2\",\"/knowledge-medium/src/data/workspaces.js\":\"683d8bdcc7f08d5f\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"7e94c4e74a93e1de\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"04849b86fd639953\",\"/knowledge-medium/src/editor/atTrigger.js\":\"89c0da9e5888c129\",\"/knowledge-medium/src/editor/autocomplete.js\":\"c3bed2c88ef61a72\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"3161c528ff0c0da4\",\"/knowledge-medium/src/editor/contentFlush.js\":\"82ff136618cb1769\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"db598170397fb31b\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"55715c7c0ef8dafc\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"12f19f46b4694d58\",\"/knowledge-medium/src/editor/insertImage.js\":\"80659b8273529593\",\"/knowledge-medium/src/editor/openReference.js\":\"bfa8c70a9cdace32\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"121d9bd1afcaa2e1\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"edd569de75e55a23\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"8a3cd90254b8503b\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"31d43e9614c9abb9\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"97577ee51c56925b\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"6a773618995098d2\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"6c46f1b803d579be\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"12a726265aff7a8d\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"b69b1264eec1b3f2\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"c0b1c9ec76b1a576\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"bb8bc45fd19b6750\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"24338551244dd611\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"3e853478bdef56a2\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"2768d74e57bbb3f7\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"cce119dccdb59420\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"ae16719147b2ed13\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"8af585de956ddb5f\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"ccde75ed0905df95\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"29a9e1e06e022ee5\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"fb60485ef08af4a9\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"9adbc50469062207\",\"/knowledge-medium/src/extensions/core.js\":\"c4b9645885b29a9d\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"9c167e4ee1932c07\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"8fce04969aa95bf5\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"e9e2f4234777642e\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"81dc5067330245b3\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"4e9108b8260c00b3\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"2a9e94da34a0f09d\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"a9f344ba0f0a7ccc\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"c805e1bbd5634acf\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"6123ba29dac177cc\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"c9a554e145d0d133\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"b92aaede24303d95\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"f82b66009691b99b\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"121ed4b92e431625\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"b47dab4f317751e2\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"a40aa7464cf32868\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"1d35a591bfbc7194\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"ebc9cb073e42cdae\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"4711780f7f35bf6d\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"3f50541bc899d143\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"b323969e4bf8eeab\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"5875cc6f67571c04\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"2f09bdc64f4f4031\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"be004c3fa16ecaa6\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"211b28535bee4d2d\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"c0b393fc258de067\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"3de4e1ee5143d474\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"b3725779ce5f8435\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"aa9db3745de6afda\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"1f13908e190e91ef\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"d6a1cbc0a4c132f8\",\"/knowledge-medium/src/facets/facet.js\":\"e5f233d024c6a3a8\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"e8a79ceea9be79cf\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"9487395b6252742b\",\"/knowledge-medium/src/facets/togglable.js\":\"d35a8031874e527d\",\"/knowledge-medium/src/facets/variantFacet.js\":\"26e36fdc7ddd46b3\",\"/knowledge-medium/src/facets/verbFacet.js\":\"e4cda7503ae00779\",\"/knowledge-medium/src/hooks/block.js\":\"4ce39daf9906130c\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"7e00f621b8601687\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"0782b072ec2bd0ba\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"298c4c01ef5caaf1\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"14e8a17da8225275\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"b25d027d43cb731b\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"e8dc7df78eacf0b2\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"386c441b691a4ab8\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"3065a459ac658bb8\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"807a6a635547bd7f\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"1c950f0e2734fc55\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"ede1045e39a8b680\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"b0e3c9f8f70eb787\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"c0019d61eada4410\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"08ba5e5b0f877b32\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"6cbdd8b85872c18a\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"05729f48d00f50af\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"b6a95e1feb7f209e\",\"/knowledge-medium/src/lib/utils.js\":\"dbf33270931ea552\",\"/knowledge-medium/src/main.js\":\"9d8665ff1e6c900a\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"5204bb0423b08087\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"f0c2aab7c6b959d0\",\"/knowledge-medium/src/markdown/context.js\":\"d1b9dffa3ad29b7f\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"4f242d16d5a28b6f\",\"/knowledge-medium/src/markdown/extensions.js\":\"57cbf94bda36ab69\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"d5079285f6eff2e9\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"3eca5d19f993b021\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"34ae1ae3c70fa3fe\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"b820404ae57fcc74\",\"/knowledge-medium/src/minimal-editor.js\":\"af54e3598e3b4b81\",\"/knowledge-medium/src/paste/armedCut.js\":\"6069c9eb1c2564b7\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"d2c525d9f550e77d\",\"/knowledge-medium/src/paste/clipboard.js\":\"5efd7040d95d81b5\",\"/knowledge-medium/src/paste/decision.js\":\"708796d38096c509\",\"/knowledge-medium/src/paste/operations.js\":\"ff839a69f0ee0e53\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"cbed5c34ebdbc041\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"d9e02b57db94cf45\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"8361be738301a5e2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"467d31edde0c4286\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"78ba90654057b81d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"a9deefce24ab222b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"bd13c0595a732c5a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"906e8a36abcc11c5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"7202554517d8ad4f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ab18d4f3269db92f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"960acf355cf17315\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"a9bd89a66080be70\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"e16c89834cf4b7dc\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"435b4e33b7f0cfb1\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"7cf9e9785820bbac\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"55c8ab9fdd141a64\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a1b684f36c5525cc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"7d844084b774ce4f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"400f8fee77ea998c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"166a0ee02042a87f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"7a526532fa30c048\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"a818f13314b9160d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"5f400c9ef5e267ab\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f8a8a8cbfc0d74ed\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"3af88f486e254860\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"cf0bf179da52e312\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"5f39177cb6a7d006\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"32b55f4e103464b4\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"bbb2cbf5469af42a\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"85361979a71161e1\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"166ff4ed5434bf89\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"d90acf826c83bcb7\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"92b32108db1af362\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"adb62953364b1602\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"918aec3eae9d4ce4\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"ec24d520a3d8865f\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"953c202e65321792\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"2126240a0fda6cfb\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"60e09beceb4d5470\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"588597527ceee0ac\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"4d2ed21634e9e2ce\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"97f9e7f0a9c24e5c\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"8b73fa8a0efd6a0c\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"642faa0b94b67461\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"0bfc4213cb655597\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ad0ed8ea4cff545e\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"a4c462bf22746991\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"3186fcaf776ca214\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"6ec52034917bcc5c\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"348f2df76a43340e\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"75f8941d38d6f9d5\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"105e9dc4b27cf3a8\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"387e3c6dec324f15\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"51dadcd8b53b5910\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"8529e312e9f3bd95\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"348df76d725049e9\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"56775838195920d3\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"7ded810b04908f2e\",\"/knowledge-medium/src/plugins/alias/index.js\":\"d3aa2a898c3ee474\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"458aff781e3b72a4\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"08709f705185b41c\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"1d2bac5be2425cd1\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"359b82bf4058d8fa\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"9bf5584e4c270488\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"0458e65924b60e8a\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"545b242fba1c8b4d\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"a4700760d9c8da00\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"920965c57ae94c36\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"2ddd60eb30f9511b\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"6f33e786cd154bee\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"8b3b7fb533966177\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"a0a8298a7026ebff\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"ac032e5ec3a3d847\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"7f268eee9e29990c\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"f67e92e51e102c92\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"905273adb448bb0c\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"ca35176f9de82eae\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"9f223081b48654dd\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"c0aaca6593e58015\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"bcf6e6d1d03e763c\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"a9d059bc8f64d192\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"f6fefa2c2d0fdea9\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"c0cdc9a3ac991093\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"8e58bbc750a542b2\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"0604b1b5533c79a0\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"fbb1d8d1eb2c0d6f\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"9023cc75576758ea\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"fc8871502c0777a1\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"5863fb279f23dbd8\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"8d3e481f266e39b6\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"f836683d31889d7b\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"32628755c01b8dda\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"9a5b6bc1de7a6c97\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"bb6b126c81666189\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"e47c5d37c0384e21\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"a764ec1ff76753ed\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"9a69a7a940564a99\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"c27b11c1e8d58b77\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"b808e23ccb73722a\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"8d2647650499d249\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"13949e8d3ca4e0cd\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"34d0b446ebe69d60\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"27ed75944403b85a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"e0f59b3d3a7d8cba\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"49bb69f811f5b188\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"4908968770e5197a\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"e775afdf1346a59b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"c3008dcd364c408c\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"52115a44d7de3a9f\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"0ee63ea646ad66a2\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"7ad0aad625829755\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"78c6808abf749bf4\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"174d063a85b8cd25\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"57853846c280b71c\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"95f69560dece1af0\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"914e788cd79c9e43\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"6a789ec13fe9f379\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"c2c2f0ad33e42ccb\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"18f362ed4405cfdc\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"fdf1aa2ac5e72a52\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"5c96f86bc51535bb\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"05fa972fdeaed3d9\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"2f11f3ac77891861\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"4f9a96f8af2bb8b4\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"ef91f72b7546a255\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"b2c391f5091302b6\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"4b5932018d6a11ed\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"e7a78272cd83c204\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"0cd9560b6321f457\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"62616a73102527f4\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"a8133a62dead1d32\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"1ee8fc3e4a6f8296\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"e5eaaea294d96817\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"e3dbaa90c05cf2c3\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"95c5f28bd5f6871a\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"33d3e0c578118cf7\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"899d16df6237fa8d\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"6d608b5b337b483a\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"be8f20b097bf6f8b\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"1a29087180b1aa21\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"8f752462436ec576\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"b8849f2de5e58c2b\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"6f46e640b703ff2a\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"0e419e93ed908670\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"23dc8c8a61491773\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"85a5e8f5af3ed8e2\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"48ca0ae32b23685b\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"25d12067d7359e1f\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"d2f46028a89be3fb\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"0bc91801eea8dfa8\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"1efee5aabb3da818\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"06ab8124037abb7c\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"239caea9f25d71b7\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"68752f265efd6fb5\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"0837dd4ded5c5497\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"6bc3ca079fc8b9b4\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"f6278e3f3320e3b1\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"4c118c7b28d24dd7\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"dd8e48d26a650b59\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"2ff1193a357ad9a6\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"cac32b44a31808f5\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"29d248f64f758905\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"bb79998b40223f92\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"9402a2b0503e2be0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"22f93bcc937daa09\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"65db75098f97b230\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"7ae7feda254f2e81\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"100b3a44711740fc\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"f5734b0ec0000e3e\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"fec470dded03e7d3\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"cece1d842902f62d\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"462715061c19467f\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"a45fcc9e815c5992\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"e439eb7dd06713e4\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"59099a6ff62f0deb\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"a22bce42359b8dec\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e8c11c2bcacbed4e\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"54213b23893fa98e\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"9f85cfb617543bdc\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"9a35b815d2ac144b\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"a399dd4335fd4ade\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"ea5ef51897357cfd\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"dd3f23e024c0656a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"de22601c44484b4a\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"2d43c85198720e98\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"8aa9302f13261e6d\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"968718be71349956\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"f1da8a3809cf07c7\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"3dec76ca4cc1694c\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"85eb0e4e7c14bb8a\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"50e18a7be1fc2b9f\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c26129d7f3d16a1e\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"b0c95d2422521ca3\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"956376b92ca6b293\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"cd795ba5bc22b84e\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"53759d3c451f446c\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"7680047a446a2afb\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"a1befdfa896f232e\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f81ef29e9bee92d3\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"60e3c643a7b34143\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"52b679295ae28f7a\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"ac52aab28982e080\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"116769c8bab7f273\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"20ad37b7b9f069f1\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0b85a7d359fbeaf0\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"772d02fc2e663513\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"e3f8b733a367e6a4\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"33cd656058972202\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"81299c6468f243bf\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"f834100adf0e7d0b\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"ff5bc4761294573e\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"0e59d901b8c7c2f5\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"3beed7cef05df000\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"dfcbfff5003065a8\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"8407196d54d45a1a\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"345182bb115b578f\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"580de5703af1fb1a\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"6599ac04dc25fc3d\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"7ab9821be5b897f7\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"2d0c40bf3012abb4\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"06978cdb8280fc4f\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"55274a3b4b07b481\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"646cd35186d6eaba\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"759c81b691790cb4\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"0e2e3dbaf6ae2550\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"f4d223097e9ee8b6\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"080034cb8f9a35e5\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"0cc5a69c4cf246ea\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"e08a79f1757b98cf\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"ec0dbd0c7ae05730\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"29a812ae2bc7b232\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"12beb1148529df6d\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"7026e4e64ad0cf54\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"1f3094fd23a0c98e\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"708e00b3e9c9f8da\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"61c53b47e3f70584\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4c3e3e2ec7f0b2a2\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"191ed6ffad2edbac\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"c22d79725ee8b89a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"019fbf00e33b837f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"67e8c30c31a6e952\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"b4f242b65fd985a7\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"06bd22b96ec9c222\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"6be9bb9a3e162468\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"7371d91e6fa0f937\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"1216c43578610a10\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"82b393809a75c62c\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"b9cf9ebac0221ca0\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"dc8bd435e5ad7bb0\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"47ed8c673341e18d\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"02563ce76d7f10ce\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"608bda7863d30ab4\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"354da1cc630ea858\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"a16e2082aa8dfba2\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"3bae7c61901d98a4\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"293b8081b690d000\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"c1407b89678e0746\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"65b592e1f6fcdbfa\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"2ba6fb0da6b485cd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"299116d5c0c07517\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"f29b42c218600546\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"165f63fe808f3fbd\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"153eb8e16cc1c268\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"49a1c50c346aff11\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"9467be7e1ee58848\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"afae05a438c32abe\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"73f71681469fc552\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"f3350d8b655a9964\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"8dc0c49f4067f8de\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"5d458031c05abbd9\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"53adc11bf27c7c1e\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"4e3d937df850b5c8\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"2899cd287fdb4303\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"d01487e2887e84f5\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"8942a2e5772012b0\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"35c2c637685feff4\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a5a041c146f61552\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"8d91b5a7fdbc8eba\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"d04cf8d5d478ea61\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"c17c4f14a59bed52\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"c535214916f1f4b2\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"6463cb27fd3b14cf\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"82b74c757d29a7ed\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"cf450b1749ffa013\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"356986774a55f55a\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"2ac11e56536ac336\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5266ae1a1845714e\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"ac9c259bf10fafdf\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"af83768ced4310a9\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"96fb52d4b4f10175\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"4ecfe6fa4b1f1987\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"cbe7e5bcc8b500d4\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"3d3c21c1eef720b4\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"49add7de455ad035\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"69788524159b24ac\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"4c47e7ddd0d06169\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"0a4607938736986e\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"367fa09db8b80fe2\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"335b52e2ea717ecc\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"ae7f16fdaffab70c\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"1cea83c5130568c0\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"39495167c9e0a5ac\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"f510134780b85854\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"08135146ed26156d\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"8688cf9ccecd9714\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"a1312846efd9c64d\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"2ec7e6c4645290a8\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"ff85ddaaf7881689\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"57c28febebc34c66\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"d3eabd31325fe27e\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"9eb45480e1678ec5\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"6305e6ace0e0dff0\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"716cb8861eba7d91\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"0c761ada6946df25\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"20898a5b296d3b92\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"7ce7e7b4a043ecbb\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"ff1876d360642b20\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"2e726f2620809b94\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"6cbcf36cad938598\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"8b727dd81cee209f\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"e82db40919a364a3\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"d7cc02a9c4d387bf\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"82aee772a52cce2d\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"7edae34a87cf44b3\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"7bcdd8c89debac3d\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"281aa8a6b6a41ddf\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"5536e2df759a66c8\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"f77c136c64c86606\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"16f743824146c7b6\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"3a4ed76ee06fa306\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"4ca42fc3193a1884\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"e6bc744855f10e05\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"1ac89a682bddd346\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"0436469335137df2\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"f5f6f47b1f1876c7\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"5775b201e6b0f20f\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"0266aafaa722970b\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"c879f3791e7223f6\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"12c651074ca4bc96\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"a60ca5e195bb9a70\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"a80e73699dc57eea\",\"/knowledge-medium/src/plugins/geo/index.js\":\"ee3414eea6b8eee2\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"125f4778dddca267\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"ddedf2cba0b40676\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"354b45991d83d16a\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"12a49e5a5fd4b1bc\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"e051f435a7384e70\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"7d603e1f9c777ca8\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"c45093f9b5eaede6\",\"/knowledge-medium/src/plugins/geo/query.js\":\"ab3de910f1296497\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"6c9e483652d3054b\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"ee3cf166052ee37c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"e10f4aeba34389c6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"50fc39954d096374\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"bd3aad794fb78bae\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"b9279da1054154c8\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"dfa77cc90cab78e7\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"ba148802c651423a\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"50900d6bf3f39b55\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"18e8b4185dcb5d86\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"16757bb04a38fd56\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"2c3ea920d3cebbb0\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"67731f0e3a625852\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"1dd1d6d1cddecd67\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"053618be5692e753\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"2fdff909bb45db8f\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"823d80197f82402c\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"54eaad44c8e79156\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"51fda54df504eeda\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"e54bfdf042932cca\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"009ad2587429f422\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"ca655a286d969b19\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"28fb6d0a5d6d5e56\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"461649a08973ebe1\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"5d85a475ae49dd85\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"6d0d04bbda144b9f\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"85aab5223b6eeff2\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"d1cabd559408780e\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"9b8d32d5e0fec6ca\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"b195c0750ab04503\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"e3f826cdb47c6a85\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"06cd2c553be6c38d\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"5dadaf75f5809900\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"8029190448a90d58\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"95caca43f19df982\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"8b9fb07f131fadc7\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5d8b8c31db65c174\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"f0702d364a8c1c1e\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"bc33bc9089610d65\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"62674996f72578d7\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"7343e9d358b16daa\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"bb12b038ff67eef8\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"06bec1dbb444d41f\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"4a0ad37da9f7a1eb\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"d416e151a7602207\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"13c74aa018017c8d\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"165b78431d6f3bc4\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"4bba82c50ecd6a14\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"55c14ebd1da26d29\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"0569d80e8cd04116\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"88140d1852e53f54\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"229f5b347b242516\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"c8576907e4d7fba2\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"8bf16ddc377eae9b\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"8d2f8ed4b5d31fa1\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"8930c8ba3487c8ba\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"f35401805602022f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"9b8eed9ba13162b8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"5a190bab8c185b95\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"31493338f939c70d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"8cbf4e891753d5e5\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"8e429dfa69709119\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"50ba647298e18d94\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"ede4f2f54c7a55ad\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"dd00f896cbeb3210\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"6ce6248e12e0466b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"50d15c6e40b29970\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"1ec4a0ff6a9033bd\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"d54cfdb87c403493\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"7797d5f3179d0761\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"7d821fdc1e5d9c1e\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"04e16655e0e31955\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"ad56353e69868b9f\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"7a019d0060d9050e\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"1b530819d0c50610\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"d8f8a3c095540bb7\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"55981c9066e8c536\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"7a38aeef586bccc0\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"856af3c0263bbbf5\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"b345ad3bf72b8155\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"9e4a13e2c34ab170\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"156cd9d6870a57ca\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"33385b46b8fd133d\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"c0cbfbebcaeef57b\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"c12a0c7257ab0dbc\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"6987b14612807156\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"7d7d7e80ea1b51d9\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"9e645b2fee84f656\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"6757196b66a9f3eb\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"080113ed2b79eb73\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"00460d2148594c69\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"9b18bd349fc7343e\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"e1fb447e3d8a3429\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"ef63ba9a27b1ac58\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3e9cf34a429f5d7f\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"4ce9aca850423707\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"6f43e83d612b01ca\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"2c3a6fe9e0f9bbcf\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"aacbcadc362f02a9\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"88491e0d4047fb5e\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"8694edbc9ee24a4b\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"ce10aade446bfe88\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"9bbfaef4c4053372\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"e50c3b4ba7c2e58d\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"b46fdc0435ebcfd9\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"a1e339ccf2695b15\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"250384c87a77d002\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"02a4e8beb6c2700a\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a7c58374ba8b77a6\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"3a5a09a24756bc45\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"3922df251b2d0856\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"05132c3dd6ad359b\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"45cb7e29cfb881de\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"e73b32c3327bea12\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"b2afda55ff76a0e6\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"e0d029183448e0f0\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"b923477ceaf3b685\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"e22704780eac6adf\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"40c9217497582353\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"ba10a5d251f5f446\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"6ba3f9bd1ca3e450\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"e178260babc5b7a0\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"318f3da86e1870f8\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"1f41ee185f60f667\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"6c311f30897e46b9\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"631c5971a7fd6891\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"8db992068cdbb379\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"057520d3a6f4fdf7\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"71f28b2bb1fcb647\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"ef9587f2320d706f\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"4eef9dbdf63a089d\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"cdf01a782599811f\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"66686c4a3aeac346\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"d9cd2a251fff12e0\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"163de7d399386ec4\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"e403f12244f17d25\",\"/knowledge-medium/src/plugins/recents/index.js\":\"70288b93835492c4\",\"/knowledge-medium/src/plugins/recents/target.js\":\"fad0fa1acb3d18b7\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"288770d4d0d90685\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"d4011db61d500d49\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"4f8578c39ab6095f\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"5552809c2a594a5a\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"76ac088b3cff4360\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"e0de4955a58a9ac9\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"ed7602840defe51e\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"a7771559fdb58fec\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"4b3c50224a722282\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"be3a8489517b7e89\",\"/knowledge-medium/src/plugins/references/index.js\":\"9cc5daa74a92e3d2\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"90f5504639c8421d\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"3d72107ba2bc92e4\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"7a72a501a34f68af\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"adcb93e29a883ae4\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"14f01fdd4d65aa4d\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"701257a6e089a114\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"5547a34af73e77c6\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"855e3b54f5a5e790\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"79393d40823bca70\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"de9832479c109601\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f127c95f9c72dc60\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"5919b196f062cbef\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"b87f064dc977a993\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"0239f9cca6c37a85\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"b8e0c4ce12c89d5e\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"807f06f38aa8c823\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"d2eb71fbbc33304b\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"5ebf38a01ba02efb\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"5453ed8083f15da8\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"89394ec305615155\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"92c042c136cfcc25\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"9f6d094034225070\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"b58666747a0bbd7f\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"3ca92acef85cf501\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"d48d9ce927b6b649\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"d971cc1633821326\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"61534797fff588a1\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"9238998b42f26277\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"a079379c1a2c6ef1\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"cf9e6f869646aaf3\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"2812d8dfa0976ae6\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"1fb582dc8d8d5187\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"e2711d682eea175f\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"bbdb51032ff30ed2\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"50e839a7974785df\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"846bf290386e31e2\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"781f69a2984f1255\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"7b17f2527ef13e8c\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"a4dcc84c41968ec7\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"3ac3890876c46541\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"563e618df8267f1e\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"c56b0f454ce375f8\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"214c50aa184e0426\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"2d5ba6767d8177d2\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"549b373dd4f975ff\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"5d8005fea11b8385\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"9c574d9a963dc6fa\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"26c360f5c97c77aa\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"2b1a48b197e8c83e\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"60046af936848a3e\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"59389ba112f5b741\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"ce962c76376fe94d\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"00f9eda3797686bf\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"34b29e71682aeb7c\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"6e778fc8480afa22\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"7d4feaf603cf5cd1\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"2610522b37a61f85\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"53c17829aa7ce851\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"34457fee51a75fec\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"5b06db06fcab6136\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"6d3a14bdf54991ce\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"45e38e173d51fb3b\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"b960ca77c33b7804\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"e9182bc66bed55dc\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"65c21a79dad7ac64\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"4e26ecffa5411f43\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"f3b7caf1d0b5661b\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"7540c10c6e38bcc8\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"d161fc68314c4507\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"a95112320b2721e8\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0c1e091ce30e3ce4\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"2326aa04e3b67c43\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"84fdff6c34bf65aa\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"7beb70d1e6189538\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"83958649dc8366ec\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"065a9769fee8a433\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"03d65cf24d00d5cc\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"b3024d8cbffce536\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"7a92e1b737ba4b29\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"ad6c6cd361764655\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"8f84b9fdd00fd9a3\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"2961495f9ceb8f65\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"70cb0bfba7e6ea22\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"f383e1bf0660d923\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"6a0fa366c022d9f1\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"f15cc2c9e0761cb0\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"847b9a0a10d33704\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"30961a742c74e6be\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"191f9f509a0b0b38\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"4aa254c32d2aebb2\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"14ca22b8b88cdba9\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"95cd14ed6269a198\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"cdca99153d3aa469\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"ae49e0b55e15835e\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"405ec0ec2110b4ec\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"44a8a5cfede42cc7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"9082437e6caeea0f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"c1972794acc18e55\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"2a0a1cdff2b9d99b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"f687efe35b51bf68\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"0e59ca21258fc40e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"4a41b11ea5fd966c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"bda245fc26e6023c\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"16edff4e1612a52c\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"0ae68a4cc6ae665b\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"55049b5c49cc4975\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"1c3967027033f0b4\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"c3a9bc9d33fa0502\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"8cfe775b37fd05d9\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"33443cada329fe83\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"f5789578056bd051\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"09f99bcc856508a3\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"b8dfae5411f4a539\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"25fb56c6cdbefa33\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"6ed002c2649c8bec\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"0f6c6c2d78abb63a\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"5871ab452ad6b375\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"fc487663588fbf9c\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"bb3293006d25f61d\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"663a4d0e8235caef\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"32d5eace7d55482c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"015ae8c97a47e303\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"83fefa91bae0070a\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"beec983e05a01bfc\",\"/knowledge-medium/src/plugins/tables/index.js\":\"b7091c4068fe95b5\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"ad648a61c8269194\",\"/knowledge-medium/src/plugins/tables/model.js\":\"4880ac35152f87f8\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"8a411f0213d3ccf0\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"da4be7acaa772cfb\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"f92149e9db434cac\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"95c0cedfff7dd23f\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"8636b61d9111d89a\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"e2ed99d2c39dfb72\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"1d146e21799126fe\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"ef17f8f74194479a\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"1c6a19259cf117f5\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"808456fc27916fe7\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"7fe0deafb6de2e99\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"78eca5e9d98e11af\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"a1881dd109d82180\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"19b4e57a8cb87be8\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"d83ea340366c8bca\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"7572bd3d30785cf4\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"cbaf6d051e19be0c\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"182465bd22597fd3\",\"/knowledge-medium/src/plugins/todo/index.js\":\"cb07f1b455ec60ef\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"a348da89d3bad1eb\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"2ff82ed85abb430c\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"284e25a1ca45ef12\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a6615a513eb6bec2\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"dfe6745d5e3591c5\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"6f88fbdefe85124f\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"071c37c3787b8404\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"5ef0d6c1c1cb2aa6\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"b25d8d962a9a2278\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"d9c839445c4571cf\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"14b43b7d23a9d642\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"f5d1519f184895ee\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"1c5d34d360717b29\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"6c55cb4d8d7e58f1\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"e88142c763595948\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"29df43b2fe1be055\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"f2bbdef126bd6208\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"7b4d8060b0a51796\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"e91ab4c99a6f7efc\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"fc860e4480486757\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"8310f447f78ffe43\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"46aea92f4a913430\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"bd3c3c16a256154a\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"f4e1968aec0080e3\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"93ef7c3d206ae4d4\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"d91ab4206a6a413d\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"5e9dc9933317665b\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"5985708ef081de5c\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"e749ac6162043b01\",\"/knowledge-medium/src/registerServiceWorker.js\":\"020f86cf37c40a54\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"33f907065790887a\",\"/knowledge-medium/src/services/accountSession.js\":\"b293a68cea9f5efc\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"cbfd547af6008979\",\"/knowledge-medium/src/services/authStorage.js\":\"98c18b19768d32af\",\"/knowledge-medium/src/services/powersync.js\":\"66a2cb22129e2a29\",\"/knowledge-medium/src/services/supabase.js\":\"86b60443cfacbd15\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"bd824af5168586a3\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"a441435b3df12387\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"2dee76e41d0d7381\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"4fc825c34e23ee8c\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"6bc9da1e44e42906\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"24ae605b63a8e8c7\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"50b145e39f225e6d\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"068a8b05c4e4d628\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"77dd6475570feb64\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"ebfe6e459f621228\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"3084bccc6f9e2284\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"0b2d46c3369cc1d1\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"106c0651748b65a9\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"1f1d5873b85e2e17\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"9c159240ed2b2722\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"9f1e1cd0abc2161d\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"6cc27cf9a39d5286\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"1fb0aa4bda10a901\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"cb958d279b5a49fe\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"f8a5bdc1661e225f\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"a6f2837095e7d2b9\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"4a1ee2a94c7af41e\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"1fd672e7ccbdf9cc\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"dd2e5d32399b73ac\",\"/knowledge-medium/src/shortcuts/types.js\":\"ed1a5668a6872b51\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"f5b35941530dc5df\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d3a30feafebb0aa6\",\"/knowledge-medium/src/shortcuts/utils.js\":\"673ad1ee3006f754\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"d3859c7d3a6aa729\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"348297511dbfba17\",\"/knowledge-medium/src/sync/byteTransform.js\":\"566decffa69bdcc8\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"e40cdb23a12a1e8f\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"a9728865d7a431e8\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"5303ef0384a867f8\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"c8d3dcc3ae9d6a99\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"8d5be99f84320947\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"08691684eccf9db8\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"ab6642912d9006c8\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"7a275ea13acb4b4a\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"1372a77222c02a63\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"c2b3a5fb1cca5f97\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"42c45e78b051e4a7\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"f3c277f9473ed135\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"13608448dedcfacd\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"a2194ee8a8ed7139\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"7c13d2f7fde96267\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"852aa371895a2c53\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"743af91e882c5566\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"94e01578c368d1aa\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"f7646e082297402b\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"1c4436b6b71d23ef\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"18395fa0d73cbbbc\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"f523b338080fe8ec\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"a2f86d949903328d\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"d7f98d62698b1905\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"3f9de995cddc7b99\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"c004367533e7fcc2\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"44debdb9771b2bfa\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"de850890bf57b793\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"9ade1d727a41419a\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"426948c9160b5c50\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"31bf05b7386c3afb\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"99b1d72162ab4e9a\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"b761a79163589f53\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"a18f5bb29b887e9d\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f95c9b1b624f72b5\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"191f0c641b031bf5\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"f3feab8f9c5fb797\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"f511df161df151f0\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"eef81353330aa459\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"f9a8a1d90e71e23d\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"de2478cfb5b82f34\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"39d55074c228229b\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"b47a39f0d209a599\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"a9e311877f407237\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"8ce482ce671e669f\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"82d8ad8cd96a9f76\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"17f40cbf27e45fd0\",\"/knowledge-medium/src/sync/transform.js\":\"56d9eaddb8b718ab\",\"/knowledge-medium/src/themeBootDefaults.js\":\"e875c5d26abf34a5\",\"/knowledge-medium/src/types.js\":\"5a0fff77cf22c64f\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"93af1571bf2cf622\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"7bb1f736b2239dab\",\"/knowledge-medium/src/utils/array.js\":\"66a286092dfdd7b9\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"45d200955270b0ba\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"90e236dac626934b\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"76caf91f9d1ebe93\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"ecb06e367e4f4a51\",\"/knowledge-medium/src/utils/callbackSet.js\":\"1b438444e7df8206\",\"/knowledge-medium/src/utils/clientId.js\":\"4935ed89384f3970\",\"/knowledge-medium/src/utils/codemirror.js\":\"d23110ed92589575\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"76e905c60c856d57\",\"/knowledge-medium/src/utils/copy.js\":\"32e53fd9c79a9119\",\"/knowledge-medium/src/utils/crc32.js\":\"be10a2d3aeae4b30\",\"/knowledge-medium/src/utils/dailyPage.js\":\"58f1204c80504861\",\"/knowledge-medium/src/utils/dbForensics.js\":\"b9b2077faa22f91c\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"7042c1f6da3cbf63\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"8b2f659dce0a403f\",\"/knowledge-medium/src/utils/dialogs.js\":\"a1acd6f732775796\",\"/knowledge-medium/src/utils/dom.js\":\"a0d7d0d6217ec58b\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"3b735fc62733203c\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"19a913c10058f8fe\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"e39ee4b37dd88bcc\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"8b2cf2fffbe52456\",\"/knowledge-medium/src/utils/flipSlide.js\":\"8e14864d581be01c\",\"/knowledge-medium/src/utils/fnv1a.js\":\"0854ad3eaaa62e3b\",\"/knowledge-medium/src/utils/formatBytes.js\":\"fe8d435f65fa2d78\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"96ddf34e17de50cb\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"85f772c64a706702\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"be311f2606a3eb48\",\"/knowledge-medium/src/utils/importFile.js\":\"1da7792c773523c1\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"1e4e89c5bbab4f3d\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"b0e9a8b91c11cba7\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"894a62e88bf68573\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"7a6f8a1eeced1431\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"159c6c01baa929c0\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"e16ed14800d3dd13\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"1347f280e267e999\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"b5eeecb4b7344092\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"0a77ef5f597a2a6d\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"2a225de39add907b\",\"/knowledge-medium/src/utils/markdownParser.js\":\"dcd22aa0891236cb\",\"/knowledge-medium/src/utils/memoize.js\":\"02a65bcbd99ec6df\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"0d47c18362917b8a\",\"/knowledge-medium/src/utils/nameList.js\":\"d994ebb4710937bc\",\"/knowledge-medium/src/utils/navigation.js\":\"8d37c591d50f625d\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"d3b62e79104438e6\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"d7b9247b1013590e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"8395de8e3d763377\",\"/knowledge-medium/src/utils/panelHistory.js\":\"abe8d9d3134b82cc\",\"/knowledge-medium/src/utils/panelLanes.js\":\"2f37b8b4156a8e14\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"2e545e66fa448af2\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"89d79f90cdc1ca30\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"37852d93963201ef\",\"/knowledge-medium/src/utils/platform.js\":\"f62d81c58a21b86c\",\"/knowledge-medium/src/utils/pluralize.js\":\"c99b391741601682\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"446ee9b8e05c93eb\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"f98b5f91538f14f4\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"487d6107db611e51\",\"/knowledge-medium/src/utils/react.js\":\"ae347956ac45d27f\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"474c46142eeacb24\",\"/knowledge-medium/src/utils/relativeDate.js\":\"381d515a3879381f\",\"/knowledge-medium/src/utils/relativeTime.js\":\"e7f44670514eec31\",\"/knowledge-medium/src/utils/renderScope.js\":\"ef5c9e057eab5d45\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"930bfcc391cb9dbd\",\"/knowledge-medium/src/utils/routing.js\":\"36f1f1a0aefb74b7\",\"/knowledge-medium/src/utils/safeMode.js\":\"afbaf6fd0b80f710\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"55cd7a16708cb900\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"962595a8ccac1638\",\"/knowledge-medium/src/utils/selection.js\":\"3a076e972cb9b027\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"b5678f7be918dc41\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"8ed1227b43485c94\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"c903999fce351f9c\",\"/knowledge-medium/src/utils/state.js\":\"714116b6e134f8fc\",\"/knowledge-medium/src/utils/string.js\":\"aa256e57cdbb865b\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"1509fa9eed80e953\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"053342b1771755ee\",\"/knowledge-medium/src/utils/toast.js\":\"2fe839280aa07357\",\"/knowledge-medium/src/utils/toggleStore.js\":\"049a99250a5ecff9\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"abb723106fd107b2\",\"/knowledge-medium/src/utils/userActivity.js\":\"5cf3b18bed84e1c1\",\"/knowledge-medium/src/utils/viewTransition.js\":\"e1130ee556910957\",\"/knowledge-medium/src/utils/viewport.js\":\"eae993b7ece2dad0\",\"/knowledge-medium/src/utils/webLock.js\":\"0f90d54788d42717\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"84809d7d9dcf380a\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"e0d5c5c05ec8a355\",\"/knowledge-medium/src/utils/zipArchive.js\":\"35d6c82f4c93d32f\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"958fd3cb7402fbcf\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"717ff145e76968da\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"5391bc398fdf623e\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"b13f34d6519e5721\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"329ad214cf8bf5ec\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"7de03e253847bb46\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"4b87140a3083a192\",\"/knowledge-medium/src/vendor/react-dom.js\":\"2bac981bc3a9e21f\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"45f01765ffd1942a\",\"/knowledge-medium/src/vendor/react.js\":\"1fe475e1993c546f\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "498f673440e8-6e2658ce",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"654abcd329a1a605\",\"/knowledge-medium/index.html\":\"654abcd329a1a605\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-BwOvAU7K.js\":\"7406228ec77de091\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"365e91e9223ff390\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Bs0LunXT.js\":\"b95b89a12bf1014f\",\"/knowledge-medium/chunks/FacadeVFS-BMysshHJ.js\":\"5044dfcd83150bc9\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BGU5UwhU.js\":\"b73fe08f19c86fef\",\"/knowledge-medium/chunks/MemoryVFS-BHHisNls.js\":\"c0fafc70862b61f2\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BqPQHw5l.js\":\"06a12c4e7aa1a912\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-Bw-fqvlt.js\":\"1ce0ba529568d425\",\"/knowledge-medium/chunks/Preview-CExLpJXZ.js\":\"737f5774b0f92b7d\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-lac6hiv6.js\":\"ce752cae5e1e0e84\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-qoPOfwGB.js\":\"7ddc75b5bb004874\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-PgIhbKda.js\":\"32c42b11ad9ac7ea\",\"/knowledge-medium/chunks/freezeExtensionImports-Dbv1dpiz.js\":\"0159eaae2cbed23c\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-3XYinuht.js\":\"e34313a349f9051a\",\"/knowledge-medium/chunks/react-BtEKiNJt.js\":\"b8290e2017517edf\",\"/knowledge-medium/chunks/react-BwZKE1Ej.js\":\"74825a170d011416\",\"/knowledge-medium/chunks/react-CBLGp7rY.js\":\"1460cc2a393ead46\",\"/knowledge-medium/chunks/react-CTrtvuUj.js\":\"6630869e4d9421e6\",\"/knowledge-medium/chunks/react-Cc5rjGr3.js\":\"632fc90d8c1b521f\",\"/knowledge-medium/chunks/react-D5Vhw942.js\":\"f4f0eae81f4a07b7\",\"/knowledge-medium/chunks/react-DEzrmF3P.js\":\"eaf13ce0dfa60918\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CoVNo4C6.js\":\"e8b35849157fc86e\",\"/knowledge-medium/chunks/react-dom-server.browser.production-S_GidVlF.js\":\"ae718aadfdc42247\",\"/knowledge-medium/chunks/react-dom-server.edge.production-6etN0x49.js\":\"ab4686501b7427b3\",\"/knowledge-medium/chunks/server.browser-YiG65BqD.js\":\"53b12f538c837e97\",\"/knowledge-medium/chunks/textarea-DQyw1Duc.js\":\"2677968a399cd6da\",\"/knowledge-medium/chunks/ui-9KNLB8QG.js\":\"a1203e426cb90425\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"516d815b29b12ab7\",\"/knowledge-medium/src/appUpdate.js\":\"15ea72a185b384c7\",\"/knowledge-medium/src/appVersion.js\":\"51a2b370fb02ba39\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"f6dda04f74e23b5c\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"312befa9f79beca8\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"c299aab7dab1722e\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"a2d68144af9b297b\",\"/knowledge-medium/src/components/BlockComponent.js\":\"6db4179a411958c7\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"e2dc8ab8c4d66738\",\"/knowledge-medium/src/components/BlockEditor.js\":\"451395e14cebf1d7\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"669909bc7fbb73dd\",\"/knowledge-medium/src/components/BlockProperties.js\":\"d50b02fce360f95f\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"5c02606b2c2d26b4\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"f295a5c7465a938d\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"1aee705d21ad01ac\",\"/knowledge-medium/src/components/DividerHandle.js\":\"e32cb3b99a0c1a98\",\"/knowledge-medium/src/components/DraftEditor.js\":\"0cc727cd5cb1d1a6\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"cd61902ff3ecac51\",\"/knowledge-medium/src/components/GutterPill.js\":\"89634ff8d785bbc4\",\"/knowledge-medium/src/components/Header.js\":\"56435fda376e37b5\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"b94dcad72ceb2b9c\",\"/knowledge-medium/src/components/Login.js\":\"481ee328273ad010\",\"/knowledge-medium/src/components/SourceReview.js\":\"05f82e0417f606dc\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"cc3615acd5fd22e3\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"fb03803837bf9cd5\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"7558a33749f0196d\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"7699d8f88812a325\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"92b842fe7d086025\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"7368da5fe5b4c027\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"59a4a920123f74c5\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"4f2751a28430ddc3\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"c0daa18038cb2811\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"ac3d07cd974b27c9\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"e821d6d17a6686dd\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"4b9dc47c58cb4076\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"61265526aceadee9\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"67eac7ca4bc7c3e9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"374294cdb0cbc54a\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"0e5968e84fa33ef7\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"6b272bac35cd5fad\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"773ffccac305ddd5\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"3dfd882f29423533\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"7758fbb0609531dd\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"59a66728258800fb\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"1af5221e20dc6dcc\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"b9bf91446f6c9f85\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6679f81505a85f5c\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"cd69e06647aa8a3d\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"30955cdad1abaa68\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"0a3cc81931447193\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"63508bd1ea2159f5\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"77a043af64663f33\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"d5ee4f4976426b8b\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"cdbf1f46fb46a0d3\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"b83eb6b49f44efd8\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"e8c10c164905e57f\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"3921dffb15f11da3\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"44ee40fe3f80be9a\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"d397618f28de1462\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"819b3f09f4929bff\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"a18886250e7805d6\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"9b5d19aac701f2dc\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"97c014bf6d349f0a\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"6d323984f302d676\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"930c39faf6f95307\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"f39bf96cb6ee4fca\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"8cbdced9c77f201e\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"d4008c1da45c6a78\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"7402d3833bfaeb39\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"15a5b483cd32c199\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"479c1d7d643e0150\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"73bd791fe068920b\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"d294cc141c9d267a\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"d7c4e27aca4f5d47\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"fa75a29dd5b8d021\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"5f50dbe2d2696b71\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"46cd86f088315778\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"435cb87360589732\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"e4f4e52f822cc5fd\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"edd9e89bcdb9d152\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"c2314e4ff432509e\",\"/knowledge-medium/src/components/ui/button.js\":\"dadace05331bfe88\",\"/knowledge-medium/src/components/ui/card.js\":\"5a420c3abde5aac8\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"2d090648e18cf2a3\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"d37950dffd5df025\",\"/knowledge-medium/src/components/ui/command.js\":\"327c1b596c535232\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"3218af7bf5c96b58\",\"/knowledge-medium/src/components/ui/dialog.js\":\"7933e1be4fc6942c\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"a9782f1ab6e0f083\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"eb5406c5d4ee1ed7\",\"/knowledge-medium/src/components/ui/index.js\":\"310e880d5f182abd\",\"/knowledge-medium/src/components/ui/input.js\":\"6593ba1b90de9eda\",\"/knowledge-medium/src/components/ui/kbd.js\":\"a5a7fc957ce0904e\",\"/knowledge-medium/src/components/ui/label.js\":\"2d2b3113c3011ef1\",\"/knowledge-medium/src/components/ui/textarea.js\":\"36a6fdbb024754ea\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"ef6979da6ae47999\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"5794b9b233d3b11e\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"4fbf9c480777155a\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"91e977a52856d330\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"04ece007c7ac1778\",\"/knowledge-medium/src/components/util/error.js\":\"197a8b2b348a15a6\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"49fb11f64274c354\",\"/knowledge-medium/src/components/util/suspense.js\":\"5060bdb51c60d75e\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"42367e73d9db3bb4\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"72b54f4e04640fd3\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"50d9513352eef482\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"85957eb74c3b7c17\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"a571229e32d02735\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"827d640aadc4a13c\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"39a9080c1462d925\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"3b1147984a49cd50\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"e0d596e0fff2ece2\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"02967273e23183a2\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"9d981557a2ffd68f\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"e2617f15ca55e210\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"962d92449bc0fd72\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"da5c3fb94d26b1a6\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"369a3bab48a95b79\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"15045c9a0f4c29f1\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"c8442ef04d2e60ac\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"845d9f5e31c5ef10\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"c75f10bab913983a\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"4b12dfb1b7ffe34b\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"a4d43554f342ceeb\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"9a80c7ae26c1e6d5\",\"/knowledge-medium/src/context/block.js\":\"e8f1953fd79c319c\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"e4e51f96a59d7170\",\"/knowledge-medium/src/context/panelControls.js\":\"3b21cb8c372c8f7f\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"d9eb261b941fd7b9\",\"/knowledge-medium/src/context/repo.js\":\"190dbb8dfcff4155\",\"/knowledge-medium/src/data/aliasClaim.js\":\"4fc35846a313e385\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"11c682b2d814339d\",\"/knowledge-medium/src/data/api/blockData.js\":\"6ab7e156ae7d5065\",\"/knowledge-medium/src/data/api/blockType.js\":\"e241c65a0048cf09\",\"/knowledge-medium/src/data/api/changeScope.js\":\"350ab9c49b9eac9d\",\"/knowledge-medium/src/data/api/codecs.js\":\"87fce2b5f2f818b9\",\"/knowledge-medium/src/data/api/derivedData.js\":\"721d36389ffbbd8f\",\"/knowledge-medium/src/data/api/errors.js\":\"56ca8f63e46aa4bc\",\"/knowledge-medium/src/data/api/events.js\":\"980cdfd5dbf560df\",\"/knowledge-medium/src/data/api/handle.js\":\"b6c6ceacf6eb9591\",\"/knowledge-medium/src/data/api/index.js\":\"5843ea76b2940db1\",\"/knowledge-medium/src/data/api/mutator.js\":\"9b0588d0eb283d9d\",\"/knowledge-medium/src/data/api/processor.js\":\"bcb8eb8e6ced32c8\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"8215d3affeaad8c9\",\"/knowledge-medium/src/data/api/query.js\":\"e2d0164718b84df9\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"ccdfe6d7ec8144f8\",\"/knowledge-medium/src/data/api/schema.js\":\"b6c6ceacf6eb9591\",\"/knowledge-medium/src/data/api/tx.js\":\"b6c6ceacf6eb9591\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"cc6c1ff0ba661c8a\",\"/knowledge-medium/src/data/api/user.js\":\"2a513704eeefdca0\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"bb3355030a0a0f8a\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"d4867e1e914852fb\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"717e94dbdc2af5d4\",\"/knowledge-medium/src/data/block.js\":\"68afde88ad5a5356\",\"/knowledge-medium/src/data/blockCache.js\":\"353e9b29715dd1a8\",\"/knowledge-medium/src/data/blockId.js\":\"a370f6ce4ee68148\",\"/knowledge-medium/src/data/blockLiveness.js\":\"5b728c562310fde8\",\"/knowledge-medium/src/data/blockMerge.js\":\"04620443ec387467\",\"/knowledge-medium/src/data/blockSchema.js\":\"c02daa93e28a785a\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"c0f74ffc9b395cbf\",\"/knowledge-medium/src/data/blockTypes.js\":\"14f44967e9da23d4\",\"/knowledge-medium/src/data/childrenView.js\":\"9168a0c50974f5f8\",\"/knowledge-medium/src/data/clientContext.js\":\"b5ea150adad2a55f\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"47f0fe52f90e60cf\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"7d7dc74060ef9851\",\"/knowledge-medium/src/data/derivedIds.js\":\"39a62ac9455f8270\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"b57ff0000222ca32\",\"/knowledge-medium/src/data/facetBridge.js\":\"f5c17e4100832a86\",\"/knowledge-medium/src/data/facets.js\":\"ebcc11ca2e21ec41\",\"/knowledge-medium/src/data/globalState.js\":\"5c65f2e7b43150ec\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"a5fb67d9097a1f40\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"2f877c40d8d250f0\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"537cabac2a624aaa\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"8ef5f419a78f1a46\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"b05dd229d1e0fdb5\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"99b69ad12c78b107\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"ca3997b4c8ae46a4\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"129a191dde6b3299\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"1ef08bcc0eb3d223\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"0f2436c18616659b\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"abfafb0307352f18\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"69b686a5e2c1812e\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"e63e9f06f0e07492\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"56ceda2b3ba9090f\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"d430f0b286afc766\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"670c6ade8a0c96d5\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"d7b077b5057343f9\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"a7894c5a1ba805df\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"fda10838dd9de364\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"e4826ed0fba7f689\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"ecad9b3a75c6b23d\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"4220501ab018a3d8\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"3d675a0944d29cf6\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"ae5260039f1a11b6\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"d78cc60d670db28d\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"14af167d33f6678e\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"707aeba26823d6cd\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"ee132baf47a9e03b\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"967aa03e27b64925\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"bb5c4c4c4c31a6c7\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"bb19f55c666b53e1\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"c265ab9f28ced385\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"e6ecc1a55385540c\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"c827a2f4ffc3e76b\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"94c69d005417cdba\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"03aae59cffd9cefe\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"d0f83d4beb8c911e\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"f3c051fe502a5c66\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"87de8e9251ec7d22\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"4825819f538eb811\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"b4675c34fd0dd85e\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"3f059552d70da0f8\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"0555dc7e69fdf333\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"f108e12337e0e6a8\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"d7442ee938039d0e\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"aad32fa3a09a73ee\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"436e5a552d13c379\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"b6b75a0926e0ee81\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"124cef1aa3481ef8\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"f24ceb2a5dff3dc4\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"3e0fc35bc345ecdd\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"daaa7d32a00dd200\",\"/knowledge-medium/src/data/invalidation.js\":\"072670c57d356d99\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"51ee653ae66da7fb\",\"/knowledge-medium/src/data/kernelPage.js\":\"3974d84d56dc8cff\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"1dd23567b766f737\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"1d999a3e6b145a8e\",\"/knowledge-medium/src/data/localDbStorage.js\":\"ddbbf6cbe49690b9\",\"/knowledge-medium/src/data/localDbVfs.js\":\"b0285c7a7062450d\",\"/knowledge-medium/src/data/localSchema.js\":\"db7d5f6dd143d0fc\",\"/knowledge-medium/src/data/maintenance.js\":\"bd285d50ffc47d88\",\"/knowledge-medium/src/data/mergeProperties.js\":\"8029a7640773c470\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"8554a38bf43a2fb6\",\"/knowledge-medium/src/data/migrationsPage.js\":\"e93c777c5d1ba39f\",\"/knowledge-medium/src/data/mutators.js\":\"3992c0565c9ca74f\",\"/knowledge-medium/src/data/openEditorState.js\":\"57e63a8a8103ffc1\",\"/knowledge-medium/src/data/orderKey.js\":\"4cd9aa5171aeca3a\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"e089622f497faf43\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d6ab90d45da34b83\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"ad9d25ecd4689cc0\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"1813bbc62f52715c\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"e5539598bcafbd5c\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"335037ec97c1c12e\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"7751a2cb79205863\",\"/knowledge-medium/src/data/properties.js\":\"f3e26847a8fbb110\",\"/knowledge-medium/src/data/propertiesPage.js\":\"35daec16ab8b59c0\",\"/knowledge-medium/src/data/propertyChildren.js\":\"d27c41e63c147a1d\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"7cd97a809edcf18c\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"76f26b15b497e382\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"794e9bea3f79519e\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"41989d766bcdb548\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"0b7e54d9ae474ddd\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"2f93bf635125e247\",\"/knowledge-medium/src/data/propertySeeds.js\":\"bbf5a846761e5c7b\",\"/knowledge-medium/src/data/recentsPage.js\":\"afd16cd2a1ebab6d\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"4c75f037919ff78a\",\"/knowledge-medium/src/data/referenceBlock.js\":\"8ebc12b9b89cda5f\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"0879dbc8dbbddb98\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"b470dfab5da1009d\",\"/knowledge-medium/src/data/repo.js\":\"244382c20dc03dbb\",\"/knowledge-medium/src/data/repoProvider.js\":\"29f90f2d2bcb51d0\",\"/knowledge-medium/src/data/rowProperty.js\":\"5f6e75ae8fc8a50c\",\"/knowledge-medium/src/data/searchFilter.js\":\"287167d188136e88\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"b97b211b39f3cf3e\",\"/knowledge-medium/src/data/stateBlocks.js\":\"5a2cc31827ac7aba\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"24f3ab47a969bcc7\",\"/knowledge-medium/src/data/structuralInsert.js\":\"245eaee5236f4401\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"0b93bcdf535a8d39\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"a9b2185be8e330fa\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"2921076faf77952e\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"adb0b94ef2c177fd\",\"/knowledge-medium/src/data/targets.js\":\"b8d2d1580ef9c27c\",\"/knowledge-medium/src/data/typeColors.js\":\"2af38bef20252ab5\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"f85bc25217a301e6\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"06a8864ea9b16330\",\"/knowledge-medium/src/data/typeExtraction.js\":\"d2f2fa4aecf4b8bf\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"bd0eebfa5138f986\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"1e1cb3f72bbdaedf\",\"/knowledge-medium/src/data/typeSeeds.js\":\"dedd8fb131aa4365\",\"/knowledge-medium/src/data/typeTagger.js\":\"97701849b3eca804\",\"/knowledge-medium/src/data/typedRecords.js\":\"732b7fae8faca493\",\"/knowledge-medium/src/data/typesPage.js\":\"fccc03122c32961b\",\"/knowledge-medium/src/data/userPrefs.js\":\"79a6634482875eec\",\"/knowledge-medium/src/data/userSchemasService.js\":\"4a0ffaf459035db8\",\"/knowledge-medium/src/data/userTypesService.js\":\"0f7f1b004e40fb28\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"a8c88da00728053c\",\"/knowledge-medium/src/data/visibleChildren.js\":\"a7f548fed031d596\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"9eb5c3325ba74b84\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"f1b4fd81eee62460\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"b66fba7ef4e0034c\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"c2c10068f955abc3\",\"/knowledge-medium/src/data/workspaces.js\":\"dbddc0bdf8fdf65b\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"0a2c2f30a82cb6cc\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"cc3552e4d5483f34\",\"/knowledge-medium/src/editor/atTrigger.js\":\"bbe8fbf25aa0163b\",\"/knowledge-medium/src/editor/autocomplete.js\":\"dcb1c12bf5416d91\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"a6d9cb5bad429ee5\",\"/knowledge-medium/src/editor/contentFlush.js\":\"e09ca0b65596b2fd\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"790ac244ec9322d3\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"61569e13fbe9cbb5\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"a97531faaf61e59a\",\"/knowledge-medium/src/editor/insertImage.js\":\"de51ee1ebb7808a1\",\"/knowledge-medium/src/editor/openReference.js\":\"de4e434644e11cd3\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"c86e1ea9ea1643a1\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"523d5cba60919b7d\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"601ca1b910b5149d\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"da95df81d41ca5b1\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"4f598406a6b10739\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"0cbb1651a3b2adf9\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"8ba9eee709afe845\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"fd3dc634dd2fb74e\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"d49912e191837326\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"db7975088347ebe0\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"bcc5158ba7e4c584\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"c74e7c6ef2120d72\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"cbe9b352a191d0d1\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"f5e608eaa32ec707\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"9393e580217199d2\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"816efb2c9cf1fb6a\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"c986dc350bb38bef\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"c8e38e7e01ac7f9d\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"6a14a45ff2514bd1\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"364bf2cd2f30a9f8\",\"/knowledge-medium/src/extensions/core.js\":\"0f8b573d78b29386\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"03eaa099742ea813\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"37cb330481e001b2\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"f58ea59371384823\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"4ea0094b7f03ce74\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"45044aef0a4a2105\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"2874732d9cd92080\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"a3f5ab09f43544dc\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"72b3f87bcecf63e6\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"c30faede7722df35\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"6485fd93174492c4\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"d30095995d59ebbd\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"644cb19d2866893a\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"89313e26c1808f78\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"d23156eadca04392\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"fa7e00843638c546\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"96d1c7cd88300cc2\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"336d9ba75e3b90fe\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"2dffd192136669f8\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"f9890c67e1dabcfb\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"04e83e4db594c2c8\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"f75cf01dfcab2d53\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"29663b98aa8d3802\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"6da6fe3e0dff8721\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"564bf35f8625ea3b\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"571d5eecb980ad70\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"cbc15ecc676635c6\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"6c1a58c5259f034b\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"380bdfe2528151d5\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"06e8660a97d1e9a9\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"36fef07859452907\",\"/knowledge-medium/src/facets/facet.js\":\"d8372484dfbe144a\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"6ace3de4f78ecfd7\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"f42d359482960dc3\",\"/knowledge-medium/src/facets/togglable.js\":\"23d0a5de2bb8bd86\",\"/knowledge-medium/src/facets/variantFacet.js\":\"617eedc8a93fa7f5\",\"/knowledge-medium/src/facets/verbFacet.js\":\"5fae2d8efc5f4ca0\",\"/knowledge-medium/src/hooks/block.js\":\"a2d03f93a518b70d\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"dac16dac7bd0d8f0\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"c0bf3026e54af07f\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"c797d735fc5f6e4f\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"f92eef10ec50b627\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"71e55d804df2acbc\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"09eda521b69baa79\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"2dcdb02b1310a892\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"60b640c9082ece91\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"c41b592c3fec6ba0\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"ffc74374786bf8de\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"c3bede8a31026a53\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"e81c769df0db0a16\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"f7b4edba185b71a3\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"be4af8f0883fe9a2\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"03bed0f73cb553e8\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"f7b86c5c72724eee\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"ddf0b1baff1692f9\",\"/knowledge-medium/src/lib/utils.js\":\"42a3b320fa2f75c3\",\"/knowledge-medium/src/main.js\":\"8fdba38ed8a5d8b6\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"806eb20e7c613926\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"a39569d95c5f8803\",\"/knowledge-medium/src/markdown/context.js\":\"f9595ed39c3ab274\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"18de1753083097d5\",\"/knowledge-medium/src/markdown/extensions.js\":\"15904f65ee768991\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"59bbe1f46760b7dd\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"da99b380a503851e\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"bca18d43af708e0d\",\"/knowledge-medium/src/minimal-editor.js\":\"6a1af8e8c7534605\",\"/knowledge-medium/src/paste/armedCut.js\":\"d6c7af5b506c6ac5\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"475b4f255dfde49a\",\"/knowledge-medium/src/paste/clipboard.js\":\"0417ec74637541bb\",\"/knowledge-medium/src/paste/decision.js\":\"4cce41d73075a5a7\",\"/knowledge-medium/src/paste/operations.js\":\"98fb113119b9f63f\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"e74e515fab57b5c3\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"b99d62f0d2b3414c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a2da7ef4297d300b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"dfdbbef88908bf25\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"77a9122547246147\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"16577821c5cd6ddc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"a4581e443f2b1c79\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9c8d7255f71f8660\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"00b1b9cd1b7b5302\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"d34a46e295e60d10\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"8497613fea4dc02b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"f6db8e9dd2fa2bae\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8fdc688db275339a\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"0962387359996723\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"c4ce53e22ad2559b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"a1c48cf8090d590a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"58ae1774ff41a7bb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"43741ad005c61025\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"8242e49fb0b92841\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"5b8b6611f0ae333b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"cbd6c8e1f9986e86\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"e827ff8c8187746b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"41d5486191d2e74a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"a99d8fa28bd0d0df\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"33c5b5534ceee19a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"3ea7ba647cdc5699\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"a440089979925db7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"c903a70bf00d5dc3\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"c29b6b5c16711c69\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"0d75616d1075099e\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"3e4b379654af0b82\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"916d4301caf858d7\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"5e7602294eeb9bcd\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"4fa27eff496057c7\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"f233672babd9dcc3\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"4f9d74bf90095a7e\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"254d7a9f107dd223\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"4eadd660b9b65f0d\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"e34a6e1c65d8d109\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"356f83d4b4ff7f84\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"e3d1fe600d538a10\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"3987f0ab8ba7be6c\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"06b7e6f7430edada\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"22dbd510d3f57548\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"a0e8bda4885d19f4\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"c66a64cbdf07718a\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"75a0961959780b59\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"0e92b46a84d6f15c\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"7c4fac067f3273b8\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"8396cd11768745ce\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"19554b90e3910004\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"db272c6ecf0448b2\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"2cd0603744d72d74\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"1176720569c01001\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"911218793f64baa6\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"4f535192a22b2197\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"a48d33e70abd1d71\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"d741e3f1854169db\",\"/knowledge-medium/src/plugins/alias/index.js\":\"d75065dafbeb7b73\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"4271f8680c08246a\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"6dd64162914afd6d\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"be00843f4c2f3242\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"76b4e95bf5e199a4\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"9bdb509e4058bfb1\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"152e31a97d9d90dc\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"3fb95d1c94a64d4e\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"e3a030610c97b607\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"afd727a389d7437f\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"575b6bd22379d356\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"8c21e6cb7e2d5500\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"9d2e6392787ddabf\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"ad3438d0fc1b5aa4\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"e0b4ccdbaf17a395\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"79a279c02c8cad90\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"c50bd05e1debe833\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"8595d5a4e5fa7b8d\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"05efbea7d6773b85\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"d1171c49d32486b5\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"9946579adb963d15\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"9fca8362e8201bf7\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"92be8723b7736702\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"8b5876f3ab6abb34\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"b3d2a8c574c8fc57\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"fe08f28f88746dcc\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"b153c1f255fb1cdd\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"8ea13aabfcec13f0\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"ff7899ae73a28907\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"23303e058032d1e0\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"55d48c02f34747ec\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"9c05f86c518e10e9\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"606f4d92c8727459\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"ce460e545ebd91c2\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"24dda849e2e35873\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"21da8f4ebeda0dad\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"6646657d6a8abc5b\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"df14239d58a8f2de\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"a1be35a0a0a7f3e8\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"13431ff8b9fa0700\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"b411e50140246b0e\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"d7c6f4ffee1b4eb4\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"7fcbc7ae6f7fd9e4\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"56da5fe7f29d08f1\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"2c364cd6e77dd9e1\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"80379ddee2018d3d\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"459f09596c3e31ab\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"788281e7b1f14bb0\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"339a82a77455631c\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"afd930702808bb1b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"ddf349716e205492\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"6116513c967b90e8\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"17579a3be458ff9e\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"bd6f306af5881d83\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"a84b758d62ea4cfa\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"fd837e78279438be\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"00abd8a6821ef0e7\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"d08980e5d9e967a3\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"d02321d4d1e73c1f\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"af6034d9cbb06daf\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"0fd6bee8711a6b89\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"2233781223e0cb73\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"34a641fb1f2c976d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"c27976995ed1510a\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"ef06be9355b9e890\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"536882a637523ce6\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"4e6a3307d726a2a0\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"c122ba77f24a0905\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"8de5a6bc8a45e0cf\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"3a3fc1f0d65b8d16\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"4875f742d4f740fb\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"bc16e4f5633cfc35\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"0da20ea0dc167b6a\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"0cf946bbc840ab19\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"c40672ab786cfaa9\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0c69f633d50716b0\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"b77e5a483c423110\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"f675028f9592b0f1\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"3a87a3332af7d871\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"cbd33dcbd0d36fdb\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"182c573fe2f87b6a\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"fbb3e1a07332106c\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"f58c971a16c9e946\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"432318c7b0a92a79\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"c56d7b74d3d31a21\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"85f5746c19d9bb28\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"2aee8d5f132ac657\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"3dff86dd9651b57b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"e63ae28b043a8202\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"9fe5e4cf91131b6e\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"e5c1c52d8f0a2e60\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"1c192a22065e9570\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"c4481309da300d6c\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"1d28faf33370c425\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f086197effdd0538\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"23d496a58f0d3a69\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"89762da2066c1391\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"230167a6fcb40b2a\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"9f4b496239aafcc9\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"d5e5eeb8bf453757\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"ed03f7c6f6365e2a\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"815c18ac87e27722\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"8b73ffe1098a6562\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"bdfe3e693ab42837\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"717fba735621430a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"4430def6ed4d35e9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"69fad72137bc90ce\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"b8a279da609959c0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"346b84cdb7772a6b\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"a0429ef1a76264a7\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"054daf16cec47eb3\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5918208b71d8b58d\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"ee3e088a3a234087\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"e9796316ffbdaf66\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"e4a7fcac13a0edad\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"c1b18581754fedb3\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"65a093746a969fad\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"dd5c226545301a9d\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"a37cab30d89e19d9\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"923d67c17fa4b6a6\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"b51b86fb8356fcaa\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"412ad5f30230f7c9\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"fc1dff8b0703ff9b\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"5b12a761a0b78b4e\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"13085117b26c85cf\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"b8f2453f8bb7cb83\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"bcf8c6510ad03ee9\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"903b528c1d3de960\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"c58f89d5892cf177\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"c73f31a2e0f9193d\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"c2b46f264df65a41\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"6d2e434eefe159c8\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"1285e20f7e2f67a9\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"d8aee618ef96bec8\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"da087e02e32165c6\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"70a0e225d05406fd\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"644a5db568b74dd5\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"6bffb23cb35ea02c\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"09ffbdf15c45492e\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"9d4be1099053fe5b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"bc55c8847c1e02d7\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"36e8edd3043d8aa5\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"fd76d8476e94693e\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"00c4aac413760483\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"2c4c6cec65b2d224\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"3cf9e9e6b5821737\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"9c44f1567542391a\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d7210552cb7f7d94\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"2888214d8df740c0\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"f8c9f5282422c4f0\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"f0b68971f1567600\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"6076619f00f06aba\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"2cd23fc90fb72d25\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"c7984251897cc9b3\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"0a5db838e79cec67\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e52ecc6f90affe88\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"6a5ead3b5eacff5b\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"163d9e5d5b9b45f9\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"517db29a906c8f0b\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"fb97be7fd9d17963\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"e924c7b271387932\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"65e7e2715ef3151f\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"10f90fa69162ef63\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"7572c71598e5dd75\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"e8aef93759d78762\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"756d323788b89411\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"e5435e9a4be18354\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"bb50b99151775132\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"aab7b3d65c550593\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"967815ec87104727\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"8ad28d7ff243894c\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"df034c173dcdb45a\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"acb31244fbec3b56\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"dcdfe9859de68b51\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"54ebc2a1474d7fee\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"44a40547a8910eac\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"8780fcd5659698b8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"547b67c44aab8d38\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a3993f36d14bd37c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"26afe73dbf312903\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"02b3b587c006c7f1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1502dcd976407fcd\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"1723801d49fd4cce\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"8a8cf8e656184514\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"ace0254c639242fc\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"42cbf0100fa7cd10\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"d9658125b6f5af58\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"17f410a6a7250d06\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"ce84489a7d8a0914\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"81965ce65d36a84b\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"19538cd9b5c6a98e\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"cac6e70235029a55\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"55b912bd0124ad40\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"4ce3b06fcd22a9d7\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"695a057ed19c6c5d\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"d821d252ccfad0dd\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"92bba28daea6c4c8\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"9a9060d1b041dd1d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"f98d4acae1d87b7f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"de9a977ae4ee55d5\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"5c810dce3319360a\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"a8b831e72064af72\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"954cd927026127e8\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"703e079242bdffc0\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3547e2e83f7a66b9\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"a4a8fd1f56872d2a\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"61b3e75628cc8d80\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"459fbbf3da1d9861\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"700f6bb33e929ae2\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"fd32d9ca19bd4240\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"7611d22678839680\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"917667a897013af5\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"46d2f97de1d44c24\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"febc5a378b7ec7a5\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"3bfd90e82bc0466a\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"f093ec38441346d4\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"90f0371c367d34be\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"8fb7f2187eda2ade\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"93e20ed3a477c03e\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"e333eaa26dbfec50\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"931fab6458823691\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"092cea1ad9bd246e\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"5f473f4df1dcc832\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"55c1d80830d320af\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"96a6c44d025fdfe2\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e01a85efc5a73efc\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"3adf724c6175c117\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"dadc5e992cd5b0ba\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"25b62357792754b5\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"8d6218e22d8b859b\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"fcb308c90387c929\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"da2fa69da78a9e59\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"b52f97422b06abc0\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"8168c33c3151b74f\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"49b965a4cae383f5\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"ff49cd0635a6d667\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"cbd9228f230ca872\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"cc460bb6a97d9def\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"7cd3ca93fb584ee1\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"b00d60d555b0c677\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"03bd2dc481c3de51\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"366ac077a7200433\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"50efec7a6dba7418\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"228394c6df5e3197\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"1ee54ba68c3703b4\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"088b737a980057ba\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"601a256548be0ca5\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"79ec14fb7143bf4e\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"52f2b3d905c063e0\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"8f4a5232cd77662b\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"5f89d87b31282917\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"cf165c58cad7ae28\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"cfc0e5edafeb11af\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"21af2a6dfffb7d1c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1f5c69c4403880d3\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"d5472ac2ce78edf1\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"077c346c7a1e1818\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"77afdc782f7f75ef\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"496c73cd6fe2e927\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"a7b9f8d9783f58ee\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"3119bcbb643c8bc3\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"021ef9432aecf2ef\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"e1a4e3fbd8c7c400\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"e133fa56b3d6f75f\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"6141c5e0321e6945\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"30c8e668ec5729f4\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"75e51cba5c3e0d94\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"2d98f265cebdaf15\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"17a748e83aabe4f3\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"f2e0ccb1e952d917\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"74147c8e2844c7a7\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"e96914b655f78553\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"9076b231ad157654\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"8c1c7467bcfb2393\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"a455531165119dbf\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"e507e0efebb1b2ad\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"ec28fce1a85d4953\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"dfb8be8f0dc213ed\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"376c57495809f15f\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"a24eb743a09a2199\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"baacb1d59922ae36\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"30ba84693d65b150\",\"/knowledge-medium/src/plugins/geo/index.js\":\"f99fcf0d35862f41\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"9b71abb44874720c\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"56de496b47403892\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"00c9adcc400d8f5b\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"b2f4af265c5e5e4f\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"9132cf6d5c4a3db4\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"158aa37746540d36\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"582536acac50f2f0\",\"/knowledge-medium/src/plugins/geo/query.js\":\"43c0737d06b8985f\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"d1814739d4eb959b\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"ede4efbed2c38a4a\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"c9e1138e3f21a096\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"d614f9bce4a91792\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f23b44e51ff6a93e\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"c5aa402f1227b6cc\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"6f7b309bf8a74446\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"a6444e801374f688\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"df65286e76a46e5e\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"44990dfc0e96e69f\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d1fcdc9c10a99dc0\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"6016dfe663a18cc6\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"e705c35cbb6926c1\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"226447e8f3eed754\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"40d4b934ebbee2b1\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"cc7e872940375966\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"5f8e065587a550e3\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"d52d7163276d30ec\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"3fdf299f407ef9ca\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"b1608ba8f5e562e4\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"0548ce94b6d5ee6e\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"4f43c7c3b3fefd91\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"97bd659e928162ae\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"d6e4889306ebe3c7\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"be43b22e8b29d089\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"84919e531d57fabc\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"3cc3c6ecdecb9bfb\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"7487ca1c5591d174\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"135356f7c44acdaf\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"0312e8c3b1e890e0\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"18d4722a367f838e\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"c710e2d2fb2f0117\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"9d74ddf50bbf8035\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"6d3149a90803d098\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"11563d50fd8c15ff\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"bddc49beee61dbef\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"1e255683226483ce\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"5d581845cb243846\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"2500450c75a2ae03\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"e2c70917a32fe76c\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"90159aa16ee9c56a\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"c5f4e7802e7c8e52\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"6e0282547cf5a1b1\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"0cec9762a0a2fe97\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"8d12c8c069cc0709\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"9c64233a55771118\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"f2538db738dbad5b\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"39d1a2af4a6b8c92\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"ce25d5584eda7254\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"84d2958f0c8990d1\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"a672d9165e91cbe0\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"808b779d8dfed804\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"41b1046f71843217\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"97351a77283ebe9c\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"6f5cb07af160a8fc\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"20009d8cb65d0e5c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"8628750039f7c209\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"16e30a5a4c7f8556\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"4e66def5409f2645\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"b5d56341913c78f8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"2494c68f5dd4607b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"79ad744be1d0abb2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"4c6eb82a159e732e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"874eefaa95a7a993\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"86d9278cf6c6dbac\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"1343a482ac8b20ba\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"4c0c90a0c78bcd51\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"546837765b7cb890\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"e511fa9de5866edc\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f48ad2686304be40\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"a117c0272f1082be\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"a9c340366649adab\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"c94f06f1e81f1a28\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"802bc32062aea469\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"a661fa5c6412f629\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"d579242d44dd9357\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"e103f86c5a900acc\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"1dc571abee888a36\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"371ca69beb49f846\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"20c40133ff25076d\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"6979472ffd623803\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"e1a44296d3305c83\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"46a950a55ac87234\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"7b04dcffb2f894cb\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"0470c8862a9b2f3d\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"444ca5e352677c9a\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"5643aa45b99ee877\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"fa5c03f0e5cf41b5\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"e4602439aea7be6f\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"4cd9a7fc151e7e19\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"c1d387e89e4634a2\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"420d91473f7ce6d9\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"6e2f7e315b47e5cc\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"238e9f18c8326a78\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"de38a4cd96c42c60\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"9ed5925bbd408dc7\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"4b8087f8b584dc32\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"a6a9eaa4c7ac75b6\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"0de134d13976d43e\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"d4b98f131d0a62a6\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"56607153a74edfc5\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"442f71087b8b64bf\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"ac8487a632a0ad69\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"8493a1e283486cb4\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"d6d4c0defcdf82e2\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"643a85e14454424a\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"0287992255ae37b6\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"90f6dfa9728453a6\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"c81671e12f95543e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"170d758e97dee554\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"0be67be817f971dd\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"db6639ca729956ae\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"c51be4f66a86461e\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"1f28201150389338\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"2d24ffa1abffd1df\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"4d68b341e415e58f\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"cf999ebf87a17ee4\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"e262ef1950e9ab49\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"486c707fd2d8ff5d\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"4233949c51b8084d\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"d3d37dc5f78f0b10\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"e54c85e3c218c204\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"e0a9f748841cae80\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"0147917cbb5b1e03\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"83dece84adf05998\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"9121bd7839822b1c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"6b29aed0bb7699c6\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"07b1c96079df4d2f\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"7a5efc23bd7beba6\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"9862a9fa3a48661c\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"998e3a0469402e8a\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"b9dff6ed946a05a3\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"59fc83280bdd7111\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"c9d094fc09776a30\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"911c763553141dea\",\"/knowledge-medium/src/plugins/recents/index.js\":\"de35145353c013e5\",\"/knowledge-medium/src/plugins/recents/target.js\":\"2d94894bed3a81ea\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"b09044b5538b6cd6\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"6e42c4fda13380b0\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"f8c5a7a203efec11\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"29c14b4f9086d31d\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"29f0559248b5ddab\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"989d746bdf948049\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"8c069a993d2ec733\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"e2da49fce2d8fa62\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"ecd039fa5fd8225d\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"a2d31183924956b4\",\"/knowledge-medium/src/plugins/references/index.js\":\"996f6197187cf291\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"e62ae2059c5bf685\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"0e2a0d029d4957b2\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"38ca8941c0e9a543\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"78e8fc659b226262\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"2e896188c6c73ae7\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"80b2cc67f39481ec\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"57616d9fae8cbbf5\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"24201e4a9805b383\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"d92d584b0bc18a16\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"aadbc50ac3df32f5\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"537a23657084614a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"9d754882178976ca\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"ddeb7775db2fc50b\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"122f373b64ee165f\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"0af3d4936bf31473\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"92bc79af1ebadb53\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"40ebda2a7c324f62\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"45d9fb91f7c8a9da\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"96bedf788bf484f7\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"73be34369a23bdb4\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"a2ad46bed9764ab3\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"2e9e12e2a50b7e8c\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"19e2a444a5c63776\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"9e8b96b64716035f\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"7dce1686174f33b2\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"d2a0ff834ab85f30\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"3cf9024bb73b374b\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"22d61f16b49b7b79\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"5a7328316f6881f1\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"ba7d64a38f613199\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"68b8b5c802bc57ac\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"aa96efa0bf2ee711\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"812b5a89aa51f37b\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"139487499b85e65a\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"f02bab04292997a5\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"a80b580a238f607e\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"831d28139e9a81f7\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"5c52d5e8468d0463\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"67b19318404f77eb\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"8a66df5fe8418663\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"31a7c2b7394a5d25\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"cdd0017dc612d9d7\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"35dae150b4f86d36\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"0c723745d67717ec\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"8cc7a347a330e704\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"2f9f66fcecda4b1f\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"e00b3fbaa0010e6e\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"cb92d9cb9f324791\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"f06f281b237b0bb7\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"6fdc5472089a7a1e\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"3dec76a973403884\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c82bc6803752d4ec\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"38c056a9d35bc514\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"f3f736692ffd50c5\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"ccdff04cf8c5bbc8\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"4f0546e0bbbe160e\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"79e2381976ea7985\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"ac285dcb0dbd915d\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"7d64c6277f6c578b\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"2b49e881eb9ba1f7\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"29deb33117e225ff\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"ed6cfe721d27abe1\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"00f6fa20efa7eaf9\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"3d7ed1a1af872b7f\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"12b58cd5d8172d69\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"9beae5886295dd84\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"14b027e5f4a242f7\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"1176556e6809e1e1\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"202c53531d9ab3bb\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ac396f385dbafdc1\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4a0acf2f17f1b124\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"906413a853c6bc3c\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"8dd515110594e3ad\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"086153493d8bd61f\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"158dd857d1624f84\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"636062efcd3212a5\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"6efacdbdc1bd30c7\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"6412644d2379ce40\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"08c5fb43b94b4eaf\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"e00ee83e829ab271\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"1689c7cfd1c29216\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"b9b3807fa785f139\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"e96c43fb8788823e\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"0fbd63b3df94aae2\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"7c7a2c0aafa84171\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"5d3e40fd5ab5f9b3\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"2c8a2462881b7107\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"e38bbe1a5fb62e40\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"33ba3c8c6a8d248e\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"e6f4495c6fb9e810\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"1b4a143208700890\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"6ac974ce1d4003b0\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"4844392e010ea73c\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"06e5ddc265c57a2a\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"99685fa52ad4f280\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"48363019f7e98110\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"43e187f58bc9ca83\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"7eb4823fb58e100a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"4ea391829ed1657a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"97c68b0dc02f8b1e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"47d4a7f6ec726d7f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"dc837138351fc2c2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"02f471d9c91ceba6\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"d420861bda8bf02c\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"1c57fc5f0df58e79\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"87415460b7cfe83b\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"ba0d3fb6a6f4343f\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"2e8b41b56d25f6b6\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"a66d1d9e643b5b08\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"53c26aebc554d765\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"45d2c76d3737bf6a\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"0d5cc8a94a16ec48\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"725f15c4da976d71\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"d1dfbcc743b75f1f\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"c43467fc0cc1f349\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"c9f3850ed2fb1d71\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"280ff130a51517c5\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"5aa7445230bd3158\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"bd03f1adc3731bdb\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"17fd8f5b4cb14c81\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"a8d9f749f8a51d53\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"2091e66972e863da\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"fa2295d33afc231b\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"dd51d8e78b12c8bb\",\"/knowledge-medium/src/plugins/tables/index.js\":\"ccf2ef2ae1f5cbdd\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"f2ec595844ed6104\",\"/knowledge-medium/src/plugins/tables/model.js\":\"c6cfb0d8c55ea554\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d8042fd6578488a8\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"4f2cc37ec8fd6370\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"be4d54f843941985\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"232837a49d440c84\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"7cf5fc8b9274a26d\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"90ea6a741d320d90\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"215db5cf086a531b\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"302d2516c9b3026b\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"9ef0b54b49102828\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"d98992ab1ce2d716\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"398249943ddddb0d\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"e88a6580c4226601\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"81e44a78c1f13200\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"0af2a05f209e642c\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"d1acfc8a6ab0063f\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"6c0a1a374c8aa93d\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"ce168299adfa8c79\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"d8dca178fcde21bf\",\"/knowledge-medium/src/plugins/todo/index.js\":\"e89c8ea76375b3ba\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"5c3a51fc0cd89478\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"5a36a62e9110e825\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"96b5b8c3af881247\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"718a227562a11a34\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"957178db43df4eef\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"dca1f77363fe8a9d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"f32a1974b9abce05\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"d574fc9309dfe244\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"e669b323f9ccba86\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"6759c200198550e9\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"f37ee84e51b0ce0b\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"b23c1f7968b6e07d\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"79ccd5e0ddd952d2\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"a2c1ea5a9f8d1c12\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"776b4dde710df443\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"dd91f079c462e951\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"4722cda1bcd5a8d9\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"a268fec7aa6d0c16\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"72054750b18ecd9b\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"a1faa41447fabf4f\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"b2a6a8e04a405e1f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4bce557f7df2b236\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"52eefafc23035f71\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"33f373bd151f0a5f\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"7dac338541b92374\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"af0b2199e090ec98\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"767b6f00b9325310\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"ef63930fbd64ac99\",\"/knowledge-medium/src/registerServiceWorker.js\":\"a045697bbc1f935e\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"a59c79cd2584b867\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"bfca8a3a5e9929e1\",\"/knowledge-medium/src/services/authStorage.js\":\"596e270fa6d9c6cf\",\"/knowledge-medium/src/services/powersync.js\":\"c89413b6128ee02d\",\"/knowledge-medium/src/services/supabase.js\":\"b35c0e806df7fb50\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"fb9d7b7edd86cd6e\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"524e664a895f1402\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"8b5b4ce4b4eaf5c8\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"093978b2b8f061ab\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"920603ba97855726\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"7b642068387a0b78\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"c4e71000b30ab980\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"2f9bc3ab7b596315\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"56e39d4f661a8fe1\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"cf774f6c45e60534\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"2cdf6f962ab6f4f0\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"c538df76c0059b51\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"5a45da29a01be617\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"3385af86e4d9fb36\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"d391cece215bcaca\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"8b0e9564c0e29947\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"1099a2296310fe38\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"72a9f8e9f958fd73\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"405b3fa1c3c2957f\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"1ce3c1ba6eb14946\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"edef8ee1bf203892\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"557ba29751f573e9\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"1ea9b1dcdb8246a6\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"07547f52c73833a9\",\"/knowledge-medium/src/shortcuts/types.js\":\"36e959d39637da17\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"96a5f6c1f248e2e6\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"0ddf77b7ecdd00c3\",\"/knowledge-medium/src/shortcuts/utils.js\":\"239cdcd62517509f\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"40ec24cf7d778149\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"342b13621d66783e\",\"/knowledge-medium/src/sync/byteTransform.js\":\"7adffcecc89fa039\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"8d9f2c1be2410d35\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"62fb456fc87c710c\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"76131873c9e42705\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"aff36b4822388c53\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"e4f210fe2d07dce6\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"6aa142fd7d8feca0\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"0a3fdc72eb9a999b\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"c5de549f6b776efa\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"b5b4370e28ab8180\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"c9b94479c29b0b7f\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"6e912c9c154c864d\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"73f3a6dd34d8991d\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"48ee78382fb303ee\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"bbd7f272aa0ec542\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"26fbd3c176fe5666\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"93a209d2301e76d9\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"a10ec22dc015d3f9\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"2bb9250fa89d6e1e\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"288637d1362deadd\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"f2fb31bf0df41ed7\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"d134938fe82c5e83\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"80f68d87ca254805\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"8ef2ba3a52944589\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"077df13e40132bd4\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"0f4bb637abfbaa3a\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"11b163faa771c52a\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"f9f966c0a8f07bdc\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"42122727991d724d\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"afab9e7a9f43a6b2\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"167dd29be1dbe9b2\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"f7a649da1aa5d1ab\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"a3575a16b0b9eeaf\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"f4cc2089eafde282\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"a56fa31415de7aae\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"68c6c100ba4a4496\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"0ba3d94d65d6b0b2\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"3d67a221d0d237ab\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"04439a41b75b8c1c\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"664cc0b7f1eebf57\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"533f3f339cbd0448\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"84a9059564f2c2d7\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"038beaa3f4a62c6f\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"e56062a83e796836\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"9c4f2bec1a93d0d4\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"b76238f3e78a615b\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"5d70c634d46bc505\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"85eeb4ef533fb06c\",\"/knowledge-medium/src/sync/transform.js\":\"b0720eecdb9a4bf7\",\"/knowledge-medium/src/themeBootDefaults.js\":\"45eff608572e98fe\",\"/knowledge-medium/src/types.js\":\"8dfbe19c42c1854b\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"371d170195f6c14f\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"91e24020f375d6df\",\"/knowledge-medium/src/utils/array.js\":\"8593743527468224\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"dabce30140ea4e43\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"b6383e8330439a47\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"3155ede7899998b7\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"01c8c6ae6e42e1fe\",\"/knowledge-medium/src/utils/callbackSet.js\":\"1bf5b6f2984b634a\",\"/knowledge-medium/src/utils/clientId.js\":\"0b79f8e3588c1d21\",\"/knowledge-medium/src/utils/codemirror.js\":\"a5180688ad46c7da\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"80496a4271b0ec62\",\"/knowledge-medium/src/utils/copy.js\":\"5a296e85603c48f8\",\"/knowledge-medium/src/utils/crc32.js\":\"38697bd92255ba7c\",\"/knowledge-medium/src/utils/dailyPage.js\":\"450ad1bda9170a8c\",\"/knowledge-medium/src/utils/dbForensics.js\":\"64fe69843283c750\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"db3060f6bd98e12b\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"0ccd6aabae2149ab\",\"/knowledge-medium/src/utils/dialogs.js\":\"7b1c2f092b59d1f2\",\"/knowledge-medium/src/utils/dom.js\":\"d95c2af2855c7d1b\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"c5ba3dee92b4c94e\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"a50a85e037c31313\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"a7c863cd8a0e8760\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"bcd4f7466ac8075e\",\"/knowledge-medium/src/utils/flipSlide.js\":\"4a0734590852638b\",\"/knowledge-medium/src/utils/fnv1a.js\":\"d8cffd928f074cbb\",\"/knowledge-medium/src/utils/formatBytes.js\":\"cb5e910791321c4d\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"0ade2320109a63ad\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"7629500fdd2ab3eb\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"585241e476be59ba\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"e9356e8795a07cd6\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"ae8787bb56570403\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"1d9685852b4a8501\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"8193df09a730ca7b\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"91e5974a4dff3586\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"41a735c7718def22\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"08836e24c361ade4\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"0dabf399cc65199e\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"79c52a62a26a951e\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"f9203606f41f9860\",\"/knowledge-medium/src/utils/markdownParser.js\":\"3429b0e9972653cd\",\"/knowledge-medium/src/utils/memoize.js\":\"1303867fefe82a46\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"612f1153a3bb6fe5\",\"/knowledge-medium/src/utils/nameList.js\":\"b4704e0719b8d521\",\"/knowledge-medium/src/utils/navigation.js\":\"c88726d1e8f48675\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"4a40da2c9e17a7c6\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"6ce4b435ae5d30b3\",\"/knowledge-medium/src/utils/panelClearance.js\":\"1bc4ffd0990df80b\",\"/knowledge-medium/src/utils/panelHistory.js\":\"9514b8c6e76289cb\",\"/knowledge-medium/src/utils/panelLanes.js\":\"fff8b5da58a08035\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"f2afc7b6c80d4a3a\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"ecaf29ae1f2316b3\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"075caa33b3381c07\",\"/knowledge-medium/src/utils/platform.js\":\"7de17ccf84f8bb1d\",\"/knowledge-medium/src/utils/pluralize.js\":\"6f22821d8a88324f\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"565bb8204bc9b304\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"6eef3c9b1f85a239\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"36fd207961d7c5a0\",\"/knowledge-medium/src/utils/react.js\":\"50a5b9b1ee439f9c\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"a692e89addd8cbd3\",\"/knowledge-medium/src/utils/relativeDate.js\":\"599b685beed0af63\",\"/knowledge-medium/src/utils/relativeTime.js\":\"1dd4610842cb2f46\",\"/knowledge-medium/src/utils/renderScope.js\":\"c42948c9be4b5db7\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"da7e48576062ac62\",\"/knowledge-medium/src/utils/routing.js\":\"d8fda4efac05c939\",\"/knowledge-medium/src/utils/safeMode.js\":\"3ab1e2faf3218a12\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"b31a794ba0ccc79d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"d75f0fbeaa220344\",\"/knowledge-medium/src/utils/selection.js\":\"ebb0471755f17084\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"6e052b1478ac454a\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"2852e67c30e18608\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"b86e8fac4fb94585\",\"/knowledge-medium/src/utils/state.js\":\"dac28ee597ea125b\",\"/knowledge-medium/src/utils/string.js\":\"a13773f46c33d9e0\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"bd0dd8a6392b31e8\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"e0af38302820e960\",\"/knowledge-medium/src/utils/toast.js\":\"253d8dd6b107001c\",\"/knowledge-medium/src/utils/toggleStore.js\":\"b279b4cc469347b5\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"1d9e1ae336fd704a\",\"/knowledge-medium/src/utils/userActivity.js\":\"694329f7408affe3\",\"/knowledge-medium/src/utils/viewTransition.js\":\"11feb8572eab5fa4\",\"/knowledge-medium/src/utils/viewport.js\":\"17d728c12ff79efc\",\"/knowledge-medium/src/utils/webLock.js\":\"d146f7abc71b0812\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"7edcdba11a63d56c\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"22577d538f5982c8\",\"/knowledge-medium/src/utils/zipArchive.js\":\"7ecf0c18d34acdfa\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"bf003503615709be\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"65137e50847118eb\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"f00e8227d20e2f41\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"b55c8e7cecbec1c4\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"4c0081dd846a0741\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"edccb7295729bb02\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"61341b3e28b9000d\",\"/knowledge-medium/src/vendor/react-dom.js\":\"ffd3497392384edd\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"35dfd56d63ab5a99\",\"/knowledge-medium/src/vendor/react.js\":\"51fef07e94fca9d7\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

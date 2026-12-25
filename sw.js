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
		buildId: "ea8997bd20f4-23adeebe",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"eb7857d31dd794ae\",\"/knowledge-medium/index.html\":\"eb7857d31dd794ae\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CDrhu6BR.js\":\"176784cd81d2623e\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"164a74611e63dfa4\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DsSUN3iw.js\":\"37cc23edeb17d892\",\"/knowledge-medium/chunks/FacadeVFS-Cx21fyPs.js\":\"f04e6018095252a7\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Du03-gCc.js\":\"815bd2c2f4979f40\",\"/knowledge-medium/chunks/MemoryVFS-CFNntS04.js\":\"ab05992824684b6d\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BdVO-wDQ.js\":\"02b477f0b91ef30d\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BDMf04l2.js\":\"2fb42d7c94d2a72d\",\"/knowledge-medium/chunks/Preview-B93xyNzW.js\":\"29243ea8ac468722\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BHHIQp82.js\":\"b6e0ad5ce05590c5\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-kFh5c-cl.js\":\"2c4479d6ecb92a8d\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-sHDdFRQx.js\":\"b0eca5f06b76635b\",\"/knowledge-medium/chunks/freezeExtensionImports-C9b3xk_k.js\":\"1a1b2172f6a01623\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BXcldgG1.js\":\"4912a6a211ab1fad\",\"/knowledge-medium/chunks/react-CCN0lqDu.js\":\"3d7358c8ae63bf21\",\"/knowledge-medium/chunks/react-DVrB6FL4.js\":\"564722f4a84e9a1a\",\"/knowledge-medium/chunks/react-DcWZuQd7.js\":\"3ef8bbc355ad0b6e\",\"/knowledge-medium/chunks/react-DesApH_z.js\":\"619d01a5811ce6f6\",\"/knowledge-medium/chunks/react-DivO4eK3.js\":\"4575f3c9073e15d2\",\"/knowledge-medium/chunks/react-DoNEFQqm.js\":\"074d20eb8acc8016\",\"/knowledge-medium/chunks/react-Dxp8tWlW.js\":\"01e0fced65207398\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Cp0EcZK2.js\":\"e5114759b7663b06\",\"/knowledge-medium/chunks/react-dom-server.browser.production-kPV5VNQM.js\":\"10141b37911b26b3\",\"/knowledge-medium/chunks/react-dom-server.edge.production-HuYA034L.js\":\"2270bb0f0c2d3843\",\"/knowledge-medium/chunks/server.browser-B0DCm49B.js\":\"b450783193357163\",\"/knowledge-medium/chunks/textarea-DIt0evbJ.js\":\"575c1531dba33437\",\"/knowledge-medium/chunks/ui-C99qxpDn.js\":\"637692b7095cd82a\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"e01b6d79e139db69\",\"/knowledge-medium/src/appUpdate.js\":\"1e34999f6ca4b3e9\",\"/knowledge-medium/src/appVersion.js\":\"2b536d1f0fdc077c\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"57ee56d0de8cb582\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"7852ec49fe351e43\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"051c1c2cb2313e08\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"e99167487b49d7a9\",\"/knowledge-medium/src/components/BlockComponent.js\":\"04418842ec1a18f5\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"2fb77042f2b27aae\",\"/knowledge-medium/src/components/BlockEditor.js\":\"116c6fcafa0d451a\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"cf2a339f541c7721\",\"/knowledge-medium/src/components/BlockProperties.js\":\"d7d01f2d72702a66\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"c783729d452b7b25\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"cb6a11b7bfc2f940\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"060fdc468068e249\",\"/knowledge-medium/src/components/DividerHandle.js\":\"6fde646a79a5e40a\",\"/knowledge-medium/src/components/DraftEditor.js\":\"4b2e81f4fef79ebd\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"02f226c733f6b07b\",\"/knowledge-medium/src/components/GutterPill.js\":\"7b40ebc35dec1f37\",\"/knowledge-medium/src/components/Header.js\":\"c92669c86de13010\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1593a5f491f16392\",\"/knowledge-medium/src/components/Login.js\":\"1c0f846b816615ec\",\"/knowledge-medium/src/components/SourceReview.js\":\"e4727ddce806dd9c\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"4e7153c1998a4058\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"6fd63396c4b07439\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"889acb8f7dd0efe9\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"2f93e7c54f80491e\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"cd1d763395b22654\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"e193df51bc2bb095\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"234335f39e249e0e\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"5eaef3a4301e0abf\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"41335da0a2582394\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"b943817e8087a237\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"6979fece24d5a9c8\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"2d748b02be5ea801\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"6be1ae0a55a2e782\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"98af8717ea760711\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"c1aa230fb3078cd6\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"3b1153b76b01aed4\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"2763f37023313f83\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"4aa955ca67b3e677\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"ac34f786063003e7\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"27db6fabe5d06898\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"a5aa88e9dbef3b6e\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"04f86d4fba2265da\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"295542e9199ec9a8\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"d9c668111e4bff5f\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"b1ac581361f8a20b\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"c0edc12ed27961df\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"4cf344ffde764f4a\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"4a9843a01bf789b2\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"8b4a419d9984c0dd\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"a08feeefd2d129f4\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"4b50ce7f344e288e\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"facb7556886eb9ae\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"e210abd1c6b4ac57\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"7c5c5c13348117b9\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"c8b84ed26a9e61ce\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"796d2d3646ee05a7\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"7c8bb97e288ab9eb\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"c5d3ab680c7b93c2\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"20f5ef988b14385c\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"8f41c0f3fcc0cc3a\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"28f4530b25b0df59\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"1110b36e6e8caded\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"44dcf315bb25da4d\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"a792402fe3200235\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"fe6191beff355505\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"b6d58e42647e45da\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"86fb5865b1b5f99e\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"6aef554b78f017d9\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"a13aa59b88277098\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"7694eb2a86bb9e71\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e75fe5737d45f42e\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"b4b7e73f866070d2\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"9703663538f57257\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"d5d2afed9243e28f\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"12971971ec82379d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"09e13f10fd820916\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"17c9cf4872f4c77a\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"c3e06fd0c29c019f\",\"/knowledge-medium/src/components/ui/button.js\":\"68a1441b1c297de9\",\"/knowledge-medium/src/components/ui/card.js\":\"d2e0d61a94f75bde\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"b16417c6e35143f5\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"17851617fae107f1\",\"/knowledge-medium/src/components/ui/command.js\":\"f5d6e02fe40b003c\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"304a5ff665e1b8ba\",\"/knowledge-medium/src/components/ui/dialog.js\":\"2b5500cae37fe3fb\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"bcd60a45362611d2\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"46e71c71456396d9\",\"/knowledge-medium/src/components/ui/index.js\":\"0f3658a4a92cc5c1\",\"/knowledge-medium/src/components/ui/input.js\":\"62cb657133742375\",\"/knowledge-medium/src/components/ui/kbd.js\":\"d26550293eab3e10\",\"/knowledge-medium/src/components/ui/label.js\":\"833c82f01dfc2b4e\",\"/knowledge-medium/src/components/ui/textarea.js\":\"772072f49bbd58d4\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"81d633c6f0ef5f0b\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"36d6e316553a2599\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"c72dae3195382b54\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"a9e0b843bb9347fe\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"0d7eea48f0671179\",\"/knowledge-medium/src/components/util/error.js\":\"ab7108a95e17e9f9\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"154a4677e8d58bce\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"707fdf5fce4e0c0a\",\"/knowledge-medium/src/components/util/suspense.js\":\"b534c675c96143a9\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"2eaaf0b5a0cda1ee\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"b5d70d444a236e7c\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"fba896004f89f12c\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"62d9f37eedcc5fcd\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"6124b8b62420b3f9\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"cfef8584aa08ea76\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"6895342a9b4fac7e\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"db0ca488ab9ce7df\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"c1aebe6774c7a02a\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"283102a2d3cc5112\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"6c1ffcfcf9b2688b\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"af0830d735f79178\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"836ae2a1e6a24e31\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"0499696bafc6e055\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"bbe6902426d198cd\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"4a0b7ea529c09bc3\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"22466747742ab6dc\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"5d54fb41f84f622a\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"ae5a311bffbb72ed\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"a78267e0b03d144a\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"b2d9d0bfd6ac0fcd\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"18abad88aee21b61\",\"/knowledge-medium/src/context/block.js\":\"75d8d95a0befe97d\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"b9cc80869da0c237\",\"/knowledge-medium/src/context/panelControls.js\":\"cf90b8bcff8c92fd\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"a2bca0bade8040ad\",\"/knowledge-medium/src/context/repo.js\":\"374db25e3dfd0b18\",\"/knowledge-medium/src/data/aliasClaim.js\":\"3e8abbaa24a77cf3\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"b32691c2da48874b\",\"/knowledge-medium/src/data/api/blockData.js\":\"f756d05c83f8425a\",\"/knowledge-medium/src/data/api/blockType.js\":\"18fe5e4892ed5545\",\"/knowledge-medium/src/data/api/changeScope.js\":\"297fbe9d766df318\",\"/knowledge-medium/src/data/api/codecs.js\":\"772b705ebc6db9d7\",\"/knowledge-medium/src/data/api/derivedData.js\":\"9a1badd488e4d729\",\"/knowledge-medium/src/data/api/errors.js\":\"68ff5c92f38db9a3\",\"/knowledge-medium/src/data/api/events.js\":\"1c33f36a805520d4\",\"/knowledge-medium/src/data/api/handle.js\":\"f79e51c2176ba655\",\"/knowledge-medium/src/data/api/index.js\":\"a003c885b4b75bfa\",\"/knowledge-medium/src/data/api/mutator.js\":\"859e13f90602cfa1\",\"/knowledge-medium/src/data/api/processor.js\":\"c8dbe2fb19250a77\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"bfa6088582ed48c2\",\"/knowledge-medium/src/data/api/query.js\":\"1fd43e976743e104\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"06d15173d8bb8672\",\"/knowledge-medium/src/data/api/schema.js\":\"f79e51c2176ba655\",\"/knowledge-medium/src/data/api/tx.js\":\"f79e51c2176ba655\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"41e962efdbd378ab\",\"/knowledge-medium/src/data/api/user.js\":\"867cc74425f178ac\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"318a1f632bd5a39a\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"48671b6457f19ceb\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"0d4ba53bdd9ad44c\",\"/knowledge-medium/src/data/block.js\":\"3967a0d6a5236cd3\",\"/knowledge-medium/src/data/blockCache.js\":\"8f3163a550a3936d\",\"/knowledge-medium/src/data/blockId.js\":\"2d537ed9800ae6b6\",\"/knowledge-medium/src/data/blockLiveness.js\":\"29489ca2d1296af1\",\"/knowledge-medium/src/data/blockMerge.js\":\"1b7de1d588e2b433\",\"/knowledge-medium/src/data/blockSchema.js\":\"6d9a5e647ed4ead6\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"9e80684b3e30513c\",\"/knowledge-medium/src/data/blockTypes.js\":\"add445d0f100a9fb\",\"/knowledge-medium/src/data/childrenView.js\":\"45c75d8714c02ed7\",\"/knowledge-medium/src/data/clientContext.js\":\"bf4f2e1ff35d5259\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"82f3b8f6f20acfb9\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"39c77360a04fa8d2\",\"/knowledge-medium/src/data/derivedIds.js\":\"8a8826e1aa9e1ba3\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"1d83ea89bba931d0\",\"/knowledge-medium/src/data/facetBridge.js\":\"bb6f61b995c58248\",\"/knowledge-medium/src/data/facets.js\":\"5d83a420d99c2225\",\"/knowledge-medium/src/data/globalState.js\":\"615f501eaf87f3cd\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"daba3fed5da6b5c3\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"42fe95a5edf96abd\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"0756c025019e9ed1\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"d2fdda4343fd2ee4\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"08bd2e0309df90e8\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"e1ad4618caf66d64\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"1cac68d0c4c1c5d8\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"fb6c01ab8147bf36\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"b614d643f005311f\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"3b8eab2b140bb228\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"71161752989ce18b\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"0b1635951b7b801c\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"d70d42bd0796fe23\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"2d74f8068d379622\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"bfe1df194127b20f\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"f94e61275757183e\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"23348fb1371aa57a\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"44a7e72137cdb00e\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"548b87b5c609e218\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"46d56569b465c6ef\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"9e5e4072d171b987\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"487191af63fcf325\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"bcf41aa6ca604dc3\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"d56a16e2da9e08f2\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"fe0ca01cb2101901\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"dc2279e1fac615fe\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3665d135391f831f\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"4939794d18afa352\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"d15bd57a9ff2e175\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"929eb370536a55b8\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6e1bb9f3f3bde4d5\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"b4f1e8f004e54c0d\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"b1cee891404da43b\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"e384fa871e6db798\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"76e725fa4c58417f\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"45368068d7a66110\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"61e5c71cce76b67e\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"215e54b2d494bc91\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"d1c107f3b8168495\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"50729d418f557ef2\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9bde89f446807de4\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"11750b8d17ca29f0\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"2b1c9134f1e24305\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"f14dc53f4932f73a\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"be0785c76f7a6abb\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"bd1c4d98374b0f36\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"2764b01563d1053f\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"0744188c1cc585b4\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"d0abb2f8edbb155f\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"a591b85d6243f1a4\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"055e1fcc74d96452\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"e4268e314b6417f0\",\"/knowledge-medium/src/data/invalidation.js\":\"9978b5e3ad7e185c\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"7432c751b9cd054b\",\"/knowledge-medium/src/data/kernelPage.js\":\"0f13e1b611d0c9bd\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"d403212d482beb46\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"e0ccf2fb8d47a01e\",\"/knowledge-medium/src/data/localDbStorage.js\":\"36346ca668ffa923\",\"/knowledge-medium/src/data/localDbVfs.js\":\"308dfcedc4fbdbac\",\"/knowledge-medium/src/data/localSchema.js\":\"f9ce5c736326de0b\",\"/knowledge-medium/src/data/maintenance.js\":\"f1a199794a6b5ef3\",\"/knowledge-medium/src/data/mergeProperties.js\":\"a0ed17fd7c1b1ba9\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"067c9e5f5ad9b610\",\"/knowledge-medium/src/data/migrationsPage.js\":\"7e9f754ea5048199\",\"/knowledge-medium/src/data/mutators.js\":\"2b8ba1cb5fbf92ca\",\"/knowledge-medium/src/data/openEditorState.js\":\"b865525d9e5afdcd\",\"/knowledge-medium/src/data/orderKey.js\":\"5de278f7fbabcd86\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"bfd618fc0c047fce\",\"/knowledge-medium/src/data/outlineSurface.js\":\"5d4a962616f37c70\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"0d7dbc3f8eccd6c7\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"ed67ea86dd423dcd\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"bbaeb9a59aa2e229\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"fc09b58de1806b6f\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"f5d18f478eed749a\",\"/knowledge-medium/src/data/properties.js\":\"56a755fe6d28a99b\",\"/knowledge-medium/src/data/propertiesPage.js\":\"05d0e112029f216a\",\"/knowledge-medium/src/data/propertyChildren.js\":\"194e78d83f169f85\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"443bdffc62c5176e\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"63ea23c8c082c6f9\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"97b355983812a3b6\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"3f8b248ad0613a48\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"c75fbc8eff176514\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"c095dcdfc75c75c9\",\"/knowledge-medium/src/data/propertySeeds.js\":\"cb5b3307c9e7b2b8\",\"/knowledge-medium/src/data/recentsPage.js\":\"c386fed975170199\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"7a4f1c70b5e31a95\",\"/knowledge-medium/src/data/referenceBlock.js\":\"b25533157a20ec88\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"6507fd3f6d11e640\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"52edef24ee5d53fa\",\"/knowledge-medium/src/data/repo.js\":\"7159392a8af9d670\",\"/knowledge-medium/src/data/repoProvider.js\":\"563c562d332cdc6a\",\"/knowledge-medium/src/data/rowProperty.js\":\"06590851f847b721\",\"/knowledge-medium/src/data/searchFilter.js\":\"28c133e52ec9d7c6\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"f41c8b0eaf9e95da\",\"/knowledge-medium/src/data/stateBlocks.js\":\"109195fcdd99626f\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"fefbf7ddd7e66126\",\"/knowledge-medium/src/data/structuralInsert.js\":\"700f64967c9b8a6e\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"e94b499ecba4ed0e\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"2639c89f0176297b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"a15ac437d388913d\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"335d71cbac47cac0\",\"/knowledge-medium/src/data/targets.js\":\"b95ac593f4de8bc7\",\"/knowledge-medium/src/data/typeColors.js\":\"2a330d3702b5f084\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"d9c4f658daf0a6a4\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"61f090d3551153cc\",\"/knowledge-medium/src/data/typeExtraction.js\":\"06950e2b9fd2e7e0\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"bd9807568e8d771a\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"ca7d5f8a381a988e\",\"/knowledge-medium/src/data/typeSeeds.js\":\"f9e576d96dcc760c\",\"/knowledge-medium/src/data/typeTagger.js\":\"19476a313212edde\",\"/knowledge-medium/src/data/typedRecords.js\":\"64704d2fe769e130\",\"/knowledge-medium/src/data/typesPage.js\":\"615db3a6e45c56cf\",\"/knowledge-medium/src/data/userPrefs.js\":\"dac61c32156089de\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f446d6c3d4377700\",\"/knowledge-medium/src/data/userTypesService.js\":\"dd171474d2fa693f\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"884fc25fa3bd44f3\",\"/knowledge-medium/src/data/visibleChildren.js\":\"5d6c268bf73249c7\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"7e06aed49247b151\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"38be9219c2ab30a4\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"649dd324c720975b\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"51939150eeb8aa1f\",\"/knowledge-medium/src/data/workspaces.js\":\"07aa3081064661a2\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"049f465ece0d4508\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"48e4c58c3584e033\",\"/knowledge-medium/src/editor/atTrigger.js\":\"3821d4116869976b\",\"/knowledge-medium/src/editor/autocomplete.js\":\"dbf805e7eb08c77a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"24bdbd09420e58dd\",\"/knowledge-medium/src/editor/contentFlush.js\":\"da33ed4940a80089\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"27c07faa1827a907\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"eb740677c171ce99\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"e0d2fe1f0783e6d9\",\"/knowledge-medium/src/editor/insertImage.js\":\"146ccaf1dd7a58ea\",\"/knowledge-medium/src/editor/openReference.js\":\"9a2cc0242ee5ec7d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"2306635a1cedf069\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"3f290c4b57c6b256\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"eed4d776bf6b0707\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"3c354542a4e712cd\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"8f378707af4b2e44\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"09261c3c63927551\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"f2f9288e72d4bfa0\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"5145cbe05cf0070d\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"00454e8844e38af4\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"c57aa7313e731944\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"df2d5ca620e8ac59\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"df9418e445716a85\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"cb6224104fe7dbb6\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"992e15ad39287eec\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"94ebd36adee4fa04\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"1984df73806ed7c3\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"9030bec17fa660de\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"6ad337c0acc36f61\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"64d53b0cb3bb76ce\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"50b9e57acf100837\",\"/knowledge-medium/src/extensions/core.js\":\"66e6b02d6f9cfdf2\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"1868b64636e21ac0\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"3152d0a52963fb94\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"333e9101d302bf98\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"28acc26f41ab2fc7\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"33cf5f6ac05628c1\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"3de4151478b5c0be\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"77f5ed2e7b067043\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"0bafbfaef15ca9bc\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"5811f32414fed8ae\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"9e00b01f387b4876\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"33d117d3a7795c93\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"5bdbe1929c616ec0\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"85bb8e2cade92124\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"e96c9a8a75ace042\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"b569921b764c9ac8\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"04668d72fe29ad55\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"77e96695274d11a4\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"1b52dbcc5e697216\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"149558e637cf67b6\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"63249d028bcc10df\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"cfcc466df967f6d2\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"e5cc73f6ea4a272d\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"d9f39172986becd7\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"26ac3036dd3b7af2\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"7db61ad1c1c6d339\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"f397612388c1b534\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"452489354b30acee\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"13efe50d6fd678b7\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"04c81f374f81b747\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"1c849949eaa12717\",\"/knowledge-medium/src/facets/facet.js\":\"d3f3a562f18a2e33\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"a1e856711110883a\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"30cdf8ac464d31d7\",\"/knowledge-medium/src/facets/togglable.js\":\"9ffbfe510d343ca3\",\"/knowledge-medium/src/facets/variantFacet.js\":\"8a26e0cf4c78c948\",\"/knowledge-medium/src/facets/verbFacet.js\":\"26481edeb5ad99d0\",\"/knowledge-medium/src/hooks/block.js\":\"b4151461205b65d2\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"825663a9e2a6e2d5\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"d48ede7c1a6466e8\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"777946c6c0990f53\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"45fc090b11ec5e53\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"74ebcf52a5fa4edc\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"58e47d28612b2e55\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"94d3811c95d18287\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"dfd5f99387fdec6c\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"996d87ffbd92bf2d\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"e2d9ba24792e7e95\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"ada0112256c40746\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"29c263c81263b252\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"377e12ac771e3e2b\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"db2e330bf77a10db\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"37f8b612c0e6a08f\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"506efe3929dc776d\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"5b1f418cc27349b0\",\"/knowledge-medium/src/lib/utils.js\":\"76f842508d886323\",\"/knowledge-medium/src/main.js\":\"24debb75fd3c61e6\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"97a699b0ce4f1e20\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"3b7c6d0b77a3718e\",\"/knowledge-medium/src/markdown/context.js\":\"bafd60528707fbe4\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"4eea3c6648973f17\",\"/knowledge-medium/src/markdown/extensions.js\":\"840a20fbf0d1cede\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"da037fb60563839b\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"a8ea19ba88333d73\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"572f03605c202adc\",\"/knowledge-medium/src/minimal-editor.js\":\"01dad0a9b88fb9d5\",\"/knowledge-medium/src/paste/armedCut.js\":\"abd8749d6e8f45fb\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"285022dc488db5f6\",\"/knowledge-medium/src/paste/clipboard.js\":\"c5db4e823583b4cb\",\"/knowledge-medium/src/paste/decision.js\":\"b3f9a3b6858bd41b\",\"/knowledge-medium/src/paste/operations.js\":\"1f376ac16ac70381\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"0f790c6d07fdbd05\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"6dfec6f1e4beba52\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"29052bf674e38581\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"737e9e2f16a77989\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"956ed2487ab42e10\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"b673a9a2cb75a54a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"29992539ff634137\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"cf9e2680dce171e8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"7ff239b059559bd7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"451e4e2f1ead4ee8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"49be7eafae22bbd2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"8cc0873d5b971a5c\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cbaa1cb54db83e7b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"cd05a92243cc053a\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"342df64bc9ee8e11\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9cf1d40d2c5a7a0d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"8e71333fe316c0a8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"3af4b0365d3ae0ac\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"9e70666c63bbb641\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"881caf4536ad7888\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"dad55786bbe3b574\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"b723af650e2be35c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"d7c9b7dc965689b0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"fc7d46428387dc65\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"9cbeed6f51f2837d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"8d265849fd1ff1d3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"0aabc11e8eb3ad4b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"d884ab129adc2a0a\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"ab5e50479479bf32\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"30b6cd0745d5777a\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"ee3f85b9d05bb747\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"7e50e49fe7ccad3b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"a04f07993cc440e4\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"b24442483a8a7d55\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"da0d7cb641656ec1\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"7dad828e0370a66d\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"7af00ee68ce50e3c\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"468a224b137efe12\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ab370646044de057\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"a3d0868bb4191d47\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"80f8c49ed916e604\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"17ccd7318be1d8f0\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"28a43397fc60115f\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"c3982e2ddc7fa905\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"af85d134e81a8acd\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"c96d8dbc1012d969\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"1d7c4e5132208d2e\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"a7444432b14ab5a2\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"2a91757b2a5ea4ea\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"3dff517692fc6c90\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"d68ae74b178e188c\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"42b2e19cd762539f\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"25253d87d271f42f\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"a1e78a71013888c3\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"e4ea3c53c9cdd1ce\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"e5cbceb225e4f928\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"00850b0c4f8af712\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"8f4bdd80cf12e5f9\",\"/knowledge-medium/src/plugins/alias/index.js\":\"eb3a7b5d64d7f5ab\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"5aef17494af990cc\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"31b6efe1b76b5c14\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"16ad563d7c80b7b5\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"0064d72d399faf05\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"0a1a8ff537c69705\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"543f0c7e363d2a53\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"8445989ba304203a\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"67b82cd89475d6b8\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"ac16838599117e2d\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"91919951e98301da\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"f788246b84f5c509\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"17cea41ce0afee9b\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"cf965937963b64e7\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"eac8bfbf08049d1f\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"e516c8712010c9c9\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"b8ccda8b67b5c99b\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"9823e9412978901a\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"e977da79a7352326\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"3491d4ca44c5feaf\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"4f1590831c6a5d0a\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"ffede25218c21520\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"139d8fea17bf5849\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"dcb314a32298156c\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"98e69766fcf4e0c6\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"bd7bab8c89d64871\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"33edabcb76f69bf8\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"5ba3f6568ded3649\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"95e8ababed6085c3\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"1ef93872a5cc3da1\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"5e377d145b227188\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"fcf574c3f78e4d62\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"625e930fe9449bab\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"9cd94ce06027b508\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"1efef19a544d0a8f\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"7cecad4cec825aa3\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"c9dbe6bf6b2f96ce\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"27bb1fe506237e5e\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"8cb769428b431c1b\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"819278398ac18689\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"3b53633d1c1380a0\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"2440361689441dd4\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"f34ddf831c46f868\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"1188abe6d88b2907\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"9f571bda471eb267\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"8ca726e8287a8294\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"09111ef26125cf89\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"33a04744c092ddcf\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"f902c3d1fa29df74\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"c27b2ebba403b226\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"f46403f5b5c412bf\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"94a3f88b3576aa6d\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"447ccd2ff4b58162\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"9e63c51828e39213\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b6582e78515bc0f7\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"99290fca373bad44\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"615c9c6076ef5b63\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"232084cc2e5bcfd3\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"0078fd5b95a31bb9\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"af4b3768587bd819\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"2c73315160d50de1\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"ca2d650198736f71\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"cbd7861a2c7fc211\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"a6a47ca50c0b1698\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"f4ed11494d352b44\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"41fc6867d47a2c97\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"c71c0c654ed8b4d0\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"0103aa05c8d66d29\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"aeb165d9ea046cb5\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"8c315861ba080ce8\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"9e7515f92bcd3dc8\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"f0887acc6ca9208f\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"4f2471f96633fe8b\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"81ad59c0c03b54f5\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"d8ce3af4c6ac5c8f\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"de8d3616d5d8ab17\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"838e1524cff3e2f9\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"f3e210400bd8815e\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"2d745de28798f9d9\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"49b30fdf4a9e5a4a\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"6d2a97d7593781d3\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"2a7eb7e682fdca1d\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"844d7c25c340cb13\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"c4e75039ccf22e0f\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"9b475a1867d66bdc\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"85157fc65b3a6130\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"20d4df549a4d5f1f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"9cc9cfdd5848b047\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6313539d77047736\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"c5e07d820dc3f935\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"65583b09b771a4cf\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"c1c0028196425217\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"6b7375e8648ec0c7\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d99479af2e10b751\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"2109bd00f5425a58\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"86781c05230352cf\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"7c9729eca43bebc8\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"59aa7bd95d9c1a14\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"c5493a677240fd3f\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"e8560cd916ac80ba\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"713e537c2e2e7c32\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"ed6077811c1d6851\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"416759ecd6f62754\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"aeca358975972f61\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"1e59335bc308b4c1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"0bbc7dd3cc54571b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"9baa049e5b0bce19\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2db793b856eb7a60\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"5d53869ec987658c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"996c10b6e4c3c965\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"16fd5f7e1b37f20f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"2379746a6c82f4e6\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"1cc48e1dd122f948\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"8ca4ee94e38b6c39\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"86342cf9af5bcd2d\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"72e0c20cfde739b2\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"a89ac6a795630fb1\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"6e6fad7d3dd464b8\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"72e635ce5168739a\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"c5e83dfa4e2b16d4\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"11d7b6d0e4c187f4\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"4d02b2568dd25bee\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"221bf38c986268f3\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"de22004480a5222d\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"0e14f138a14af2d5\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"e596e1b53bb0bcb4\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"fc32aa832262ae8a\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"8034e778f740bdb1\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"592441392b8de415\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"b9bde1db2e906e3e\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"9cef854474f6d1b9\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"927fd9f39960bf89\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"25e556db9f4e6585\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"e6b0fcf1a36d2d84\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"e1649d80b3dcd9fd\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"5394e0c010367278\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"d78e6b417875d330\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"8e73d90c5bd64870\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"4bc659bb4600e663\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"6d48be152f918e50\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"19d4c5287920667a\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"71f92fc346a80b59\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"342416d1dbd0e22d\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"4b874a0b00d6681d\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"38763a9cfa58ba66\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"b941543c23fdbca6\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"47ea1df072ff0935\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"bf84cdf08285b0b8\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a392eaf6c07dc6ed\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"c9f19cb47e399357\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"a864a9ca66c6901b\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"3175b5f8276ce137\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"48cd420f9b086420\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"0defebd56ad5104c\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"4158ed77f5010e09\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"42e64c56f4b1cedd\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"4dea0f850492180a\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"ee3e91c903595c89\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"b316391a0bc74aeb\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a4b9c6de1957debe\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"4825eeb3ebd772e1\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"f5bdd6c5b7b12d6a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"30b3f71562527e0a\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"abda15ae6d0a98a7\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"ae6f361f5399666f\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"4a93fdc0e4e41471\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"6c7b58351b9319c0\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"25d8bc90419f0542\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"3e5ee240a72f4940\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"07234f68ec770b41\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"c14245759ceadc99\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"be98b5203a490158\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"284f214e5501724b\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"de9488cc18f01d9d\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"cb5fbf912878338f\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"928331c8d5819d12\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"5789ce910a53262a\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"00d3195a1669e776\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"9b22650f76194836\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a8b31072b6370a0e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"87917a3e60b71270\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"8e0048cc3c7fb61f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"479c25f610c97e78\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"40b45275e43460fd\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"c404465517a4c7e4\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"26ba724f14c67214\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"def745371d708b17\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"d4de667e39e834ab\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"66a07808c2019129\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"5c83a8b571913adc\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"5ab4d1fa249aac90\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"4acecb97685cbc42\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"13be285eb1fffc9b\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"418e27f5d69b828c\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"0b39d663fee59314\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"d9dca0e3cf0ffedd\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"c39b33380f6044cc\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"a48a1661ea1ae924\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"527e2eee55b37586\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"0f5392837596f319\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"41c8e5f9ef642fb2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d5d3f67ece40482f\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"93c0141ff5f01396\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"38b4a2f9d006a9a8\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"895bfcbd8c2ed911\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"6c9013293d062642\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"67c93eeff3bf410c\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"21847a8e1db56058\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"e630a83a65fc175f\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"56d787e9ea6f42e9\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"ac4f90ea0d842b9a\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"c18dec0955496cd5\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"ee1ab10f2b2482a2\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"c239eb152bab82b7\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"4d20b6d4e3d6b09d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"4c0fbe44ea6fafff\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"0a00fd34154ea805\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"25d3d103508fe8ad\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"4d1fe96355e8d6ef\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"14851f65dcf17838\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"3b23a1d152ac78ed\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"0212fb9581336c00\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"b49dbec088c4c880\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"6ba15221dbafaec6\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"db4192a54a6b8b13\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"65686b44b92c09e8\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"bea551309a207fa8\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"7398738c4d563710\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"e3b98b85ad3ed742\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"e6f2c64f47010ab4\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"449268814fdd79ad\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"4c4424dd4f22ae72\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"855668c4bb418d76\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"77f3f29326ccfa8d\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"23ac2a6ce807af58\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"c58c6a878eaed8a7\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"02c7dbce434c97f1\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"8a111d2177b28290\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"f557e01299f0211c\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"929958c8992090ac\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"3067e6f8fcd7d645\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"3034438317aea42d\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"165f533a8acc6868\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"2a497ac206ff9aaf\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"0956cf59802c2ce0\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"8cc54a3d404b0fde\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"d46933026d606e07\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"aff7d165268dc63e\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"a775455dd214d7bc\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"59365b3ddd13c7e9\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"cf86d0fd6d42ce8f\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"65ac6a01c9328824\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"457e1fe32cbca1b9\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"5c17851143e90577\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"4c6388155afb8dae\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"c0e20a1e1a8268d0\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"df1bb06ee92f7178\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"909a7907e3c9c327\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"55b18da51d2aa40b\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"2a730e6d75adabaf\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"921ea1cd3f985e85\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"fd473d383fb53551\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"7206d2cfdfd082f8\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"bcb2ff0335c12103\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8991895ae8ecd36d\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"c88902b6a64f0238\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"dc025abef0464823\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"e26bb29536852082\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"e2677bea91292a14\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"25901d58a3490141\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"eb678168c89a4083\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"a97f8dbcaf3e9a52\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"bb9921690ec4c7f8\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"7ec1e828c795e345\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"0a6dd9b82cda70f1\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"b0bb78dc07e863c6\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"0f1e506913006e9b\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"e49f93c43ebde33d\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"bd23b8cc98e89c50\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"286d510786e72c2f\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"9494c5eb71c957d8\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"0466e1af0d4f7c4d\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"dbfa4a406ddadcfd\",\"/knowledge-medium/src/plugins/geo/index.js\":\"1899bf1161a81ef2\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"782dc7b3da1d11af\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"5a2a403efcfa88b1\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"a05bf29a2a8710f7\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"46c99ba0380265f1\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"e3b2cfef6cfb0ffc\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"6fafa6f0287342d4\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"f68c0ae117d0b5ee\",\"/knowledge-medium/src/plugins/geo/query.js\":\"bba1e2c9f40cb1cd\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"461f880e69c6a71c\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"1fa03c6b33b3ca92\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"9df242637ee7ba61\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"82283351018eab35\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"4e627c966930e219\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"ee6ac76621608f47\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"98331756f71eee4a\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"4ec3c7d821640b13\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"e3c193e4fac9b2db\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"06b832ff76f732d0\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d31b5578dc8f1e59\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"ca8f2ae2a501b57c\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"9b9f1204e04423e6\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"8e1953aed172eee8\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"a9d7e02513b142d0\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"fd6eec162b3f7198\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"2ed7ca506b1a5564\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"d776f9092ed2360b\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"e060b4c243d39cb6\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"6616f790104a222a\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"49c7974cd7f57058\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"69557f2dbf51089a\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"42d2a49d330d0943\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"3536c02e879abfd3\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"7bc451f3a59580a6\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"646f3e02ef41a718\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"d5883c48d1a178b8\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"768dc59a89ba6026\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"5d7a9a977c920b5d\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"b6b3ed23df289966\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"2ae34a415476a0e5\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"d611b1173807180a\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"02e560b2e023679a\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"f283b15b89bbf4e6\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"509a6a9fea4b83f2\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"a7406a1ebaacba53\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"47eab4a952ba7ae6\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"be11d1fec9979502\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"f1bfd2c8453b0348\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"b3249f6837fa83f2\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"a0ebaaa44003cd2a\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"c43d58e0f9d09f99\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"bef2a6fb17f8aa1f\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"c18e6e5e3f459e57\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d5afb7d80f9b5386\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"be0b238dea90e40f\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"c42116a77d0243a3\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"4c25aecababfdc1d\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"1c4e20ff724fd0aa\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"fd3006cc979650c6\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"f79a468be3b1db3f\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"5327298b5c8a3773\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"4a40d9adfcfdda16\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"970d64662e5a590f\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"70a1598d99107f4a\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"a05af23145d3517e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"1b775cc37c01a081\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"06649eb53675a643\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"150482e0c8c55c97\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"97b34bf54182a5d2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"7357e9b6259f7eeb\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"cbd7100c207f2e1a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"468f09f86411da1e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"06f4c61e51ca8e81\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"3f1d4d2226d2693c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"15e1e704c1986fb9\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"5ddbd48de9b836ff\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"23a31cbe7c980e6d\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"9e8a814731e64a65\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"77aab571b9b5de37\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"5ae112bdc0328293\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"1a844603225aa268\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"008a0c294dc6f634\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"452db30240b369d0\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"fa924dbe899ad319\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"7d16060f792cf0ee\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"b0ba712fc06489fe\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"fd609de92a490405\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"12d39a3fa4d677ce\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"a8c0abd2dcb676b1\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"7b54cc6948402b9d\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"b2a9652d804a9975\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"c790f9445d61c2ee\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"9711cf94c8aebf60\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"739e99a80a57ebaa\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"a54ade251ee2ad93\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"c15e2aaa7b844321\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"ff74e7a8b798b597\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"4b3ac66025b4bac8\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"12fda0170f716f82\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"946801c71b7c3ed2\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"4355865247ac9500\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"ac28c121c3b77623\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"983ae7666533f3ad\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"659a52f4753abbfe\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"2217f718899744ba\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"6f72f2b886057b9d\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"05500bfd453caddf\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"5354b4b8c594b0bc\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"90916d7763315c91\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"2fb4d5623fb85bdf\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"ee5a79940d02a0e7\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"3540bf0162a948b2\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"d2c0b66d56fcdf35\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"495340940709e4c2\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"ec11e7ab25bfc314\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"5b8e74d765d1c0bb\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"3c2cf1ad73ac6b10\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"1eb7cefde15751a5\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"b96d5bf8f2573443\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"b0595ed16fb91454\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"45f1e7795f617882\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"5a3c904689cd376c\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"e4a8f90b858f5bf3\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"0e828553e353b9ab\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"0f40a51e146e3788\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"ba23de5893814012\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"13d5d1131672c40e\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"0cee16618e214934\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"ff07dae50bafc020\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"22ccd8704241b44c\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"61299a9531430c9f\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"e1f60ab3beb58abe\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"5bd76a4d38a8727d\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"4da41d5cb0e32748\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"d2279d234e135827\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"a8ed91b4fc374b9f\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"b93cb2390f65e556\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"40b6bf74f7571b56\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"f6429ca5f49f8bd5\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"8e176ade5ac9342f\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"cfd4026811267125\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"4cd61087f2246c4b\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"f483d9cabd577317\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"18163625960b58ef\",\"/knowledge-medium/src/plugins/recents/index.js\":\"7f9e363dfdca230b\",\"/knowledge-medium/src/plugins/recents/target.js\":\"206a6bf0fbe53b45\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"0f6e5dd0b8a6b07f\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"339e482c3e263774\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"c46a29fd132fde6e\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"a98b56607fe9917c\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"9a8d9dda3ad625ac\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"fa6f18473fcf3365\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"16f0c948c6b5c45b\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"8660dfd5e1db7cdd\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"d92ee22de205780c\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"741b2dec294298b2\",\"/knowledge-medium/src/plugins/references/index.js\":\"8113d43363d37772\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"b2dec5fca97954eb\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"12415586fcde6e25\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"273f47aea7d28677\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"e43762c3c84084f8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"fd596993eb41b42c\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"9d240830abf3fe8d\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"092f67a7fe929c90\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"00d657b5386b47b5\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"cf32ea5596a2df80\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"bd1c67fd5ea4f95e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"bd9e9c0cacf62f3a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"e57148a79f61cfeb\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"4522504bdb945c48\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"d9205d293726913d\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"4586884021dd7bc3\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"1749afdcfc1ac0c6\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"221fef88cb1095d7\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"0b17ceb15fbe4a36\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"6363de7168cf1d81\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"dc66e2c83802ac19\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"8ce3af26bf28001d\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"0a2d68004dbd8b8f\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"d6128c2aaabbd3e8\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"872af6ee75c8db15\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"17bec7f213993714\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"89c443d90ff70bd2\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"38ec75f554afccb6\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"e4e6a64e236c3e08\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"b6e5b89cdd56b194\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"a3572924d6e8c3fc\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"c16c2484e8a9c643\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"ba52b3dec9745306\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"bc714ba3e4764845\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"9d4264db24acbe64\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"cc3dfee52bc6ebc6\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"fd5de0ae507a3490\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"071d4a62be6a44f4\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"ded388ff6728dd36\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"ebeb0c2a6fd82b47\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"09cba72a22af4f60\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"e552da8ff895b10b\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"94e828b78b88a6ae\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"f1bae63167f81982\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"523855453845f150\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"c84b5c7ab85d1c52\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"95e72b8a67fe920c\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"74ce035205008681\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"bc54022977abbc27\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"a12fc2b19b6ee6cc\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"33350eb35998170c\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"2dc280390f8c2573\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"6dc6a8cedd6a0f6d\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"29eff24313c39f69\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"aacb23c89e303dc3\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"feeb90031ccc9921\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"8b6da7905e495bf1\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"61bd31715fa14383\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"3d73ac38fda7e9e2\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"f9f9428823fea1c3\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"33de0573e82972c9\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"3c27f0baa1e3dff2\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"fdfbc2a63600183b\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"03e57d277245ba99\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"074d3bf0a3da23f8\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"27c8e4b046c9400c\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"df0e31ab4ec2c6e8\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"2518ff1fa851b56c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"97ba5e48bbcb717d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"a1e5d63c35f0eec9\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b3019d57c2b72065\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d171571ab3c48124\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"63db912f9cc61823\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"04bec11921e23bf3\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"30a987efbdfe0881\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"8aaadd8baf80863e\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"e0402f677a42586f\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"8d3010709789e73b\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"8163db0ab11f9f7e\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"6dccccb8f230a386\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"31a7dca770b04955\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"d73055814ea9ad9b\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"086ce7b1dcbdcaa0\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"b71832c32ee660a8\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"d68c3a00c89644a7\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"7aebd3e3522e2e16\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"977d21d3e180c9e1\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"105557416bb245cd\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"be6a26f4bdb97f30\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"2e3a9192ba84ead5\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"618a9d4ac24220ea\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"2ba1264aef52a031\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"c763a40bd45ebeeb\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"ab93ce1aab8ea117\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"f6610895741cbca0\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"6ade3b2c1e3a0657\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"cd6cecc67e705796\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4cfef9b8f2c9f70a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"1c828c58ef3fec37\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"a22f282d152738f5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"e085eb067ad002e1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"271f6927f3ea57eb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"bbb0e1ba2fd2a9fc\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"94614620dd400d4e\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"609a971f429d47b2\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"cd1ed02671672b40\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"a6602dfa3001906e\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"5d1077ede367491f\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"ffe01c010ac83f5a\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"cc5288acdc718e4e\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"1f922acd75c85702\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"baddaefcc38f953b\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"daf96a536d32bc20\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"9e7d92b8eb452893\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"b9a7233984e03940\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"ff89209a130558f6\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"a44b86dae6603177\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"30f9d6eb30e01c70\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"caae042c556bdc72\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"69ff0c021a86999d\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"2e5d2162dc3b61cf\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"3b0d90ca67ee951d\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"0450c939ca24a538\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"c9589089efd3696f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"3dadb79d54fb7c65\",\"/knowledge-medium/src/plugins/tables/index.js\":\"8810be9615600096\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"f38f48209f264332\",\"/knowledge-medium/src/plugins/tables/model.js\":\"0b2cb0b7a2763c9b\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"17ba4953dc9c97e9\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"f6f9faa2832cd83a\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"4e263ceab88b14ab\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"6a9813106284982c\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"aeddc2c62da301ff\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"48e4a76d6338c4d7\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"864d15d4157fed93\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"9a045be165ad85b4\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"4330e5d6fa706c88\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"034eaa3144434f13\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"ae09c1a989ff1b3c\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"0e86e2ed6f18d97c\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"ed0cd59598db4dda\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"98d1235a2610358f\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"5b2ac9dc6b9dbafe\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"0a7e8f5ed88829ea\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"69e96bc6a8bf39ef\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"8bdf38daea9f3bb2\",\"/knowledge-medium/src/plugins/todo/index.js\":\"7c29162b8b7b087c\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"1f3f337a54b98675\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"8aa0522e1331e5bf\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"ddc7e5ad4d179538\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a6a3bc2e245c1117\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"ebd8275cadaba606\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"9c8cabf7bf5977a1\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"3af9c9b39d886a09\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"1ee2ad504e5475ac\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"f995afce15beda7c\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"ec7b57fcc63933c3\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"871d86d7e33d578a\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"48f01a481c5eca8c\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"67ac7d7086859a77\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"3dd9513b05839d02\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"940a77120563d78a\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"4414b30325386d08\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"56a59a4c7295f9ca\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"3872e178f558fe99\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"161282fa8d03538f\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"c6174cfa5c7a74e3\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"c63b9ef6e4f91f2a\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"30ae69458ac4b062\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"a094bb08031178c0\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"dc31a9651980a4a1\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"f258da5f7bd2e4b3\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"0bb7d171bd5dc7a4\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"549a9c766bfe81d6\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"17eaaa96741f424d\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"ae1526501b173e39\",\"/knowledge-medium/src/registerServiceWorker.js\":\"04241a6a5b7cd6c8\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"5ea22668cc0a8b16\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"a72860d3e6de2f08\",\"/knowledge-medium/src/services/authStorage.js\":\"2247a11019424d5d\",\"/knowledge-medium/src/services/powersync.js\":\"a759069a6085ce3a\",\"/knowledge-medium/src/services/supabase.js\":\"51b58c6344bc4e43\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"6db747a96d6ab9f6\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"bfa8b56ad5ad6128\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"497637521c25ada6\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"de2df0ba8e4eac7e\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"693bcdae76e7ea4d\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"8be33a011ad40972\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"ebe65229025a7eca\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"6fcf0d84b3e3735f\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"3aaceaa04d60c7e4\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"8ba281cfb8d27112\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"55504d68de1c35df\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"d35113b3610d5e7d\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"35ec3a8a69afe2d1\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"23ebd68de4f3d758\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"feb273264e2ab0c8\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"6b5115c26b8a6c71\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"25bf86211a7bd78e\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"d4d4fd6120a3254d\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a544b9cc624d0de1\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"a5de8027b47e91a4\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"174f9a8ecfc3c993\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"efb116b230c7dc44\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"8d7a3b7d69a8c840\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"f25755975674f57a\",\"/knowledge-medium/src/shortcuts/types.js\":\"875911debbb83533\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"5e14dfa22e161a49\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"b07fed10fcfc0d5e\",\"/knowledge-medium/src/shortcuts/utils.js\":\"78f5699aaaa14dbb\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"2daf76aa4fcd2dd3\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"67a626a8cf30fc3b\",\"/knowledge-medium/src/sync/byteTransform.js\":\"bb8cfa0711bbfa29\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"0be2207bc8ec7dd1\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"2ebd23c50f622a24\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"d622433f282607f8\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"ec82abe9118e09da\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"0817ce00b0633d42\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"68b3fc60acd338ba\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"95e21049de10dd7f\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"b3319ba2a241c3aa\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"e9d653b7c4731294\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"30fa90df79f7cf22\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"412bc65d7fc28cfb\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"d79bdf70c17c9ff2\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"c237632683534e70\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"6c9cf030976f974d\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"3b0704c71cabeb58\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"16c50e14d4e89316\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"25f175d1dfb0f476\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"23a25d92868440c0\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"08c5a9bccafdd452\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"223928e20e4ea0b8\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"295e35f2cb2c7150\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"cd8a4606e25e60a2\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"bf67b5007fe3f736\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"6a29e5c34c9f545e\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"fcfd0145c25d0ec7\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"d000de2feaca961f\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"a27714ab5303613b\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"3915cd724cbc5a80\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"e47808bd53cfa336\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"ec3bdf62abb28f7e\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"29c8ec82456278eb\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"8ad4536df877e1e8\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"e55f3331d2fa77b9\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"414a0536eee97ca4\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"2fe188804c8ef5c5\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"6157e887cc5f5f49\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"38770f9d621adfcc\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"17f804e476ce9e59\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"224103733ddcde6e\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"88d20d1531a9e5f8\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"7ea3189d2926dffc\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"d90ccb59944e77fc\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"357096e13d12ba7c\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"4ac77313381f98a7\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"9c26725b54d367c1\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"73509b26cc3ff49c\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"42667043657a1fbe\",\"/knowledge-medium/src/sync/transform.js\":\"108b8f80f3455ad1\",\"/knowledge-medium/src/themeBootDefaults.js\":\"15bdaab14f1e1244\",\"/knowledge-medium/src/types.js\":\"9de5fa8039a8e81e\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"61b45b38e694d8b9\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"fb19d509b4702c2a\",\"/knowledge-medium/src/utils/array.js\":\"6fbd2b9c4e7cc5e8\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"bc3bcd0797ea392b\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"5a7fa9a6792e0d36\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"65d737be4dcafab7\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"de1f49ebe3edf102\",\"/knowledge-medium/src/utils/callbackSet.js\":\"1a39daeb79d85a84\",\"/knowledge-medium/src/utils/clientId.js\":\"f6c149f13a07b1ad\",\"/knowledge-medium/src/utils/codemirror.js\":\"8291602caf441410\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"bf5387795ff6595b\",\"/knowledge-medium/src/utils/copy.js\":\"395be993a1fdc86a\",\"/knowledge-medium/src/utils/crc32.js\":\"5ff0d42d468199c7\",\"/knowledge-medium/src/utils/dailyPage.js\":\"5a5bbe4eee8ffa36\",\"/knowledge-medium/src/utils/dbForensics.js\":\"717201b06c9d9ffb\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"5e980277635d06be\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"df01e25199187fba\",\"/knowledge-medium/src/utils/dialogs.js\":\"79978704d521e610\",\"/knowledge-medium/src/utils/dom.js\":\"a87c12b84347c1a8\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"247254d90567c555\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"1621bde407216af6\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"89decc0a0882576c\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"d1d2cf758239ccc7\",\"/knowledge-medium/src/utils/flipSlide.js\":\"771930306ab01d0d\",\"/knowledge-medium/src/utils/fnv1a.js\":\"26e85726b1d8f2b6\",\"/knowledge-medium/src/utils/formatBytes.js\":\"97a4fc7f229fe012\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"e44fd1263cb5c9bb\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"a5ae4453cc09cc61\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"0331649c6ae6de95\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"cc37e51c02e7064e\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"7421fcadfd1800db\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"272017d3ddc104aa\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"213b722e5cc2e365\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"b650b5bb3d3d96d4\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"e2b18fc9ee4948f6\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"f5b91190bbcd3982\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"1c31d651e855f69a\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"e04567636c29ded1\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"f701319bf5e0b756\",\"/knowledge-medium/src/utils/markdownParser.js\":\"6b433469df210d75\",\"/knowledge-medium/src/utils/memoize.js\":\"e57810d5d38972ba\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"33637d02c5e61fbc\",\"/knowledge-medium/src/utils/nameList.js\":\"fe04323f1d59cffa\",\"/knowledge-medium/src/utils/navigation.js\":\"09be974ee16c5fd2\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"ffd5ba5270027a66\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"40155f03ceeeafec\",\"/knowledge-medium/src/utils/panelClearance.js\":\"edaf36840411d955\",\"/knowledge-medium/src/utils/panelHistory.js\":\"de8b65331f5c6b95\",\"/knowledge-medium/src/utils/panelLanes.js\":\"92da12d087837286\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"f52391bdf11564ca\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"200eb4f8cb288a28\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"4ff506ddeeac1ba9\",\"/knowledge-medium/src/utils/platform.js\":\"49a89c751810ad24\",\"/knowledge-medium/src/utils/pluralize.js\":\"776d18b6ddb8909f\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"23aaaad6dd892acf\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"bcdfbc948942411f\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"1e1e2e504947ce73\",\"/knowledge-medium/src/utils/react.js\":\"7838904cb134fb8d\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"0db657e836940c76\",\"/knowledge-medium/src/utils/relativeDate.js\":\"aeeb60a9c547f59a\",\"/knowledge-medium/src/utils/relativeTime.js\":\"9fc779511ecd333b\",\"/knowledge-medium/src/utils/renderScope.js\":\"64d85b18902f064c\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"5f7a18f290b69a8e\",\"/knowledge-medium/src/utils/routing.js\":\"29d83db315c62386\",\"/knowledge-medium/src/utils/safeMode.js\":\"aec7b9598fd5fc68\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"d14058125d98311a\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"2f2d6eb0db19e046\",\"/knowledge-medium/src/utils/selection.js\":\"859bff98470378e2\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"f1df5f206dda1a87\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"5f6b51ccdec18b12\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"06d29e9ed7090c1a\",\"/knowledge-medium/src/utils/state.js\":\"9bc944b88132e5fd\",\"/knowledge-medium/src/utils/string.js\":\"9269eac76b980db5\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"e808e800c48a15ba\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"bdd2e47065e95fa4\",\"/knowledge-medium/src/utils/toast.js\":\"523f98086e93c031\",\"/knowledge-medium/src/utils/toggleStore.js\":\"f137519330d7f0ea\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"1fda54abd1810c02\",\"/knowledge-medium/src/utils/userActivity.js\":\"09a3b8087200afae\",\"/knowledge-medium/src/utils/viewTransition.js\":\"a26b3e1f200000af\",\"/knowledge-medium/src/utils/viewport.js\":\"96b53e6c5e7693df\",\"/knowledge-medium/src/utils/webLock.js\":\"42c0ce63a843f1bc\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"0018a7eb5628ed6f\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"74564d7ef2dcfcf2\",\"/knowledge-medium/src/utils/zipArchive.js\":\"f4d07bdf161f18e8\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"ec03ce68809d7f67\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"d1d7403d375ec623\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"06e7527dd7e0f904\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"0ff057794be2824b\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"ba36a53c6f590b94\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"96631c57f6910abd\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"b03565f273f78ec3\",\"/knowledge-medium/src/vendor/react-dom.js\":\"7c7e1f6f2a624c35\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"5e2e4007d2809880\",\"/knowledge-medium/src/vendor/react.js\":\"13426f77726e1111\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

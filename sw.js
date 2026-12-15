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
		buildId: "db6d2f7a0373-b4c1e06f",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"0422ba3bcaebc99b\",\"/knowledge-medium/index.html\":\"0422ba3bcaebc99b\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DxixWbD1.js\":\"6bcff87ae9746eb6\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"adca4f899936a596\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CD1ijAPq.js\":\"3c01c8688dc229b9\",\"/knowledge-medium/chunks/FacadeVFS-B5hpXk4L.js\":\"e8fe1d81538d01d1\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CLsCM4aT.js\":\"a011202769051d5a\",\"/knowledge-medium/chunks/MemoryVFS-BivM-JMP.js\":\"4170da9bb688e10a\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Ci3-Kk6c.js\":\"57d8908e041ca0c5\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CXfJVBkg.js\":\"08d77c4793ad5360\",\"/knowledge-medium/chunks/Preview-BAe4OKFA.js\":\"1cc373f2d569a06f\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-aAWfUQS1.js\":\"5531d164e1072405\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-DFdiuS4o.js\":\"9d149a03168bf060\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BKnBmzyb.js\":\"2b4a3501292f439e\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-Czxp2EK9.js\":\"623cd8cad3b92f20\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BwRFanx-.js\":\"f2700aa1996e6885\",\"/knowledge-medium/chunks/react-C7h0-z6m.js\":\"c80ab234c9b65c7b\",\"/knowledge-medium/chunks/react-CTj3IDvy.js\":\"39d3918b33181c63\",\"/knowledge-medium/chunks/react-DKaqbYb7.js\":\"bccc4b2cd9f84b23\",\"/knowledge-medium/chunks/react-Dn_CQFlU.js\":\"9d5510391e597e40\",\"/knowledge-medium/chunks/react-Dpi3Dqdx.js\":\"4a717905c43ea025\",\"/knowledge-medium/chunks/react-Q--9wsv8.js\":\"aa0acd057cc83f35\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Cq6l7i_U.js\":\"e0cc63f5a22979d7\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BIAIcstK.js\":\"058dd3144d919d4e\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DzViN_NE.js\":\"d749a8271cb0e852\",\"/knowledge-medium/chunks/react-uW9UKyT7.js\":\"27b7782aed9ecf15\",\"/knowledge-medium/chunks/server.browser-CyAHft98.js\":\"9bfda2e26a752446\",\"/knowledge-medium/chunks/textarea-C02FQxy0.js\":\"2ff471b7839509fd\",\"/knowledge-medium/chunks/ui-B8QM69H-.js\":\"67fb5980eb39722b\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"2ec49572590dfb9a\",\"/knowledge-medium/src/appUpdate.js\":\"ef59cb4ed56372ed\",\"/knowledge-medium/src/appVersion.js\":\"a86762916053c2cc\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"3f300156a1ca80ff\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"58663fcf82f35f10\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"7c74a41148cb697b\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"e39b36290fa3e418\",\"/knowledge-medium/src/components/BlockComponent.js\":\"b16de07aa5b457fc\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"7d256741a3b911c0\",\"/knowledge-medium/src/components/BlockEditor.js\":\"d8ac10f8375d52f4\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"b2a4fcbb953aa619\",\"/knowledge-medium/src/components/BlockProperties.js\":\"76a8c49e58ff2915\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"9acec52cd64000ad\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"f6796867eee6615d\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"f7f7602b150387ff\",\"/knowledge-medium/src/components/DividerHandle.js\":\"ab841f020c96ae87\",\"/knowledge-medium/src/components/DraftEditor.js\":\"7d168b27dcc368b6\",\"/knowledge-medium/src/components/GutterPill.js\":\"bbe58ee56764c97f\",\"/knowledge-medium/src/components/Header.js\":\"865f1703ea40b429\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1fada003ea1fc8d1\",\"/knowledge-medium/src/components/Login.js\":\"f559ca9ee1653eb1\",\"/knowledge-medium/src/components/SourceReview.js\":\"a7373befea824e5e\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"31c36a414d104d0b\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"ef6ab1f5689b160f\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"0962888276aefb84\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d44ecddcd081bbe8\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d7e37080a2f3f3fb\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"186b89ccde8b6260\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"c1d87631aebdc9e6\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"dbb27e15eefbb659\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"911aa345b2b89c3e\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"8a708d0b82fac46e\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"cffdb604232c916c\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"7fc9372a18f0be41\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"991b7145e13b8cd6\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"7d72072ed943058a\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"1c24ecd5c85220a3\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"bbb0035e266a41ec\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"f9c633fbb1f64b96\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"97a6754c83501488\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"9e33b073a028d9fc\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"f07e343dfea4a49e\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"90b0817119a35c26\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"5cdf1c8e19971082\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"f19f3bfb6379e1f9\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"fc56850c45be8490\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"22e1b502a27226ae\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"8cc2be6b1ea07ebf\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"17bf960164e31f55\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"1a61c2f014295e5f\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"d0392714359c507e\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"00d5354231992b48\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"22758c8995535967\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"478bbb6e40f2171f\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"ca1af8cddca13157\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"09354b84be1deb16\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"e55d0762c9f50da1\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"ea836ddeed8d1b80\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"1a8b7b4917998e06\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"66e1478809296cb3\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"3986c3e43615e555\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"dd2def9e8ebdb3b3\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"7954a1a3578ca48c\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"acfa0dc997b72879\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"3f57c25a92279c18\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"1487b1048f73f5f3\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"fcf518f0716caebc\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"4f3e936ec8849118\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"37017088c22459c2\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"327de1d0f3706d1c\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"57565b93484b5a9c\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"390d2e06568541e2\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"24aeba2a0d837406\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"77b14197c6d0ee9b\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"64030f15844cf7f4\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"863770be77aaed0f\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"f2b6d8002de94c55\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"3bb3e3681bf1f680\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"6385ad2c2ef1ad96\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"f19c3eaf2cc58580\",\"/knowledge-medium/src/components/ui/button.js\":\"420b3086e3b0cb63\",\"/knowledge-medium/src/components/ui/card.js\":\"db61c6f2e4121c63\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"5ede6f148ab3030f\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"f0e39c871bdcce3e\",\"/knowledge-medium/src/components/ui/command.js\":\"3692a201e31585be\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"c82221574c05ae25\",\"/knowledge-medium/src/components/ui/dialog.js\":\"569f36dec93b6302\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"96202af70a4c8df1\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"b4dc4701f121bd05\",\"/knowledge-medium/src/components/ui/index.js\":\"0e4342d0107b06b2\",\"/knowledge-medium/src/components/ui/input.js\":\"ccb1d6c4efc13533\",\"/knowledge-medium/src/components/ui/kbd.js\":\"6bf6539316e657d7\",\"/knowledge-medium/src/components/ui/label.js\":\"0d5e69d5bf90f1c2\",\"/knowledge-medium/src/components/ui/textarea.js\":\"44e2dc286af9146d\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"f818c6e32e5dcabb\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"39c5d15f24b3d0d7\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"51deb1a56837b4ca\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"29b1b8b2bb62cb1e\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"a98596917e01e7c1\",\"/knowledge-medium/src/components/util/error.js\":\"bf209fd3c837b83d\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"139695c9dda58cd2\",\"/knowledge-medium/src/components/util/suspense.js\":\"8b41af7f3b214f60\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"b8a73083cf36984a\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"68baaecb65c97625\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"f1bac62e782953fd\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"bb6393f804d54c46\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"c1b1dafad2efff18\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"3c17efe9f9df2613\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"fec87d16ec1cfc44\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"73dac4b6e117abe3\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"bc79824fb3f54fe7\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"3a69c75708461940\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"654f5cf6a7a27039\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"3dc2bf55ca6857d3\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"eabcd5810e9dd25b\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"97abf22079636075\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"2a621af18b0b5670\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"92619e55d72d6000\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"e9215c68a8c66519\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"e326f3c379e9e127\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"f9a3f6e4980869ed\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"880dcbb198ff886e\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"9a6d2ae5973715cc\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"d72097f51e2cf41b\",\"/knowledge-medium/src/context/block.js\":\"d89134249b44b156\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"ac45fb8f1e2d2b56\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"99b7b757ebabbe16\",\"/knowledge-medium/src/context/repo.js\":\"69823b6b7d3a7afc\",\"/knowledge-medium/src/data/aliasClaim.js\":\"397e6d600a641ead\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"d661b4a7b385c09d\",\"/knowledge-medium/src/data/api/blockData.js\":\"3d37b67e8aaa4d59\",\"/knowledge-medium/src/data/api/blockType.js\":\"103b3a35cfe25b3c\",\"/knowledge-medium/src/data/api/changeScope.js\":\"c38ff435509b09ba\",\"/knowledge-medium/src/data/api/codecs.js\":\"8482ca642811cfdb\",\"/knowledge-medium/src/data/api/derivedData.js\":\"ab24ef2c6b52ea7f\",\"/knowledge-medium/src/data/api/errors.js\":\"2a7a13b7d67675cc\",\"/knowledge-medium/src/data/api/events.js\":\"14a67e246632ba0d\",\"/knowledge-medium/src/data/api/handle.js\":\"fd1600d0710a363d\",\"/knowledge-medium/src/data/api/index.js\":\"c760f3ab18c1b765\",\"/knowledge-medium/src/data/api/mutator.js\":\"056134da255fa341\",\"/knowledge-medium/src/data/api/processor.js\":\"c41111aa691a0053\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"a1f0cd833a9e2944\",\"/knowledge-medium/src/data/api/query.js\":\"406ea93e09e39690\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"6985a8f250a0b84a\",\"/knowledge-medium/src/data/api/schema.js\":\"fd1600d0710a363d\",\"/knowledge-medium/src/data/api/tx.js\":\"fd1600d0710a363d\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"c235f8e15bc14ea5\",\"/knowledge-medium/src/data/api/user.js\":\"fdb963ed968571d9\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"119d93ab5d39e15b\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"a4ae48c8116a591b\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"06c48d4439ea5952\",\"/knowledge-medium/src/data/block.js\":\"dea4745d395cd78b\",\"/knowledge-medium/src/data/blockCache.js\":\"e8eaa30c3eabf1a5\",\"/knowledge-medium/src/data/blockId.js\":\"40b0a2dc660145a5\",\"/knowledge-medium/src/data/blockLiveness.js\":\"591449177a40cbbe\",\"/knowledge-medium/src/data/blockMerge.js\":\"2dbd3e51c5aca48f\",\"/knowledge-medium/src/data/blockSchema.js\":\"956ecdcb6f9504f1\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"3a350d6713ff8c56\",\"/knowledge-medium/src/data/blockTypes.js\":\"8986edbe1840a76b\",\"/knowledge-medium/src/data/childrenView.js\":\"44ff99fda60258ca\",\"/knowledge-medium/src/data/clientContext.js\":\"2271d57171adf08e\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"8802f325e8042a2d\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"4e38a759bfd3f956\",\"/knowledge-medium/src/data/derivedIds.js\":\"7df87de77d74735b\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"57f6dc9fea705c90\",\"/knowledge-medium/src/data/facetBridge.js\":\"15fa1d735cbe641f\",\"/knowledge-medium/src/data/facets.js\":\"0736f0c8c245fee2\",\"/knowledge-medium/src/data/globalState.js\":\"92d4a6053123e2a7\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"d5561db168e65cef\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"eef3f69ce9c294e2\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"45fe35712c1bc60d\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"42ecadb892ff9c26\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"1df00226eeb94833\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"d9a5ff5d238a78d6\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"b33210a87af3c6a5\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"f367a88aaeee7b5b\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"858552327f4ef60b\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"0a2075af9b1e06da\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"57b52910ed1583a5\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"39307dc2c942a9e3\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"2db8b52551cdd676\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"7378c949ec0925ef\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"4bc2207ecd36ce88\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"1faf776449517e3c\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"a54fdb206a78bda4\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"b5529fc5a4651acf\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"15edf2e55d741940\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"42a958f303a0560c\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"98687115c1758dee\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"1d3bb97149b0bd16\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"2cbf9b24e8f015b6\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"77bcd648b9e308b1\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"4cef5ad2a0837195\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"4edc8bf79dfb9c56\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"28406ab67cdf53f9\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"ebdfc76f02615bab\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"744625e3b0fd6d41\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"fe6286e56a71cfce\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"7753f9c84c747ae1\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"06fd80f12488ee66\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"98ddd1fc3791ad4d\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"bf5715f2403012e6\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"05234219091fd3b4\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"eaf1ca265d6dd356\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"3d7cec25155125a0\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"325e74ecc80a87c3\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"6c6ea904da3c63c2\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"2df984ec496ca112\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"b462c900231dcb5e\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"5f875b7f59fd55e2\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"7021b37d04d02673\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"91b54b268d0c4d2d\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"e06d380369818e3a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"33c68cda9e878d74\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"a7a96e99668a7c16\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"47b12cd75573cd74\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"f18ad52fd8c25d8f\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"fc052247b36aef42\",\"/knowledge-medium/src/data/invalidation.js\":\"6fdcd86f7957c5f5\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"9b5167314066fb87\",\"/knowledge-medium/src/data/kernelPage.js\":\"7158cb033523a713\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"1b05beaa77205d0a\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"1d02ff65bf3588d6\",\"/knowledge-medium/src/data/localDbStorage.js\":\"26cbfb0127b2648e\",\"/knowledge-medium/src/data/localDbVfs.js\":\"cc13d47b892cceff\",\"/knowledge-medium/src/data/localSchema.js\":\"604d376e101d57bd\",\"/knowledge-medium/src/data/maintenance.js\":\"4e71b176ebed2fba\",\"/knowledge-medium/src/data/mergeProperties.js\":\"5ff0dc6edf44c88a\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"ed3aefac5b0856e0\",\"/knowledge-medium/src/data/migrationsPage.js\":\"c0ff3f9697f18023\",\"/knowledge-medium/src/data/mutators.js\":\"97fc45e4bec1c405\",\"/knowledge-medium/src/data/orderKey.js\":\"9b62a9a490bbf2c8\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"9fdc0c454c04e156\",\"/knowledge-medium/src/data/outlineSurface.js\":\"817613ac914ec3b2\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"6cafbc5664c482f0\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"a997ecebf5dc89fa\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"2cfd4490467e5d2a\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"90a624c0b77eaeb7\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"95f52f75a5c8e31a\",\"/knowledge-medium/src/data/properties.js\":\"1e8620cf34f2e038\",\"/knowledge-medium/src/data/propertiesPage.js\":\"048c3ecd6bb86d08\",\"/knowledge-medium/src/data/propertyChildren.js\":\"fa3c0a45cca44bc5\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"02cf3ae5977b9065\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"74063f825101d73c\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"38205f0ca09e0564\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"202fc9e196607df7\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"5080d041849aa851\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"bd0d3eaf2ada4d5c\",\"/knowledge-medium/src/data/propertySeeds.js\":\"98980ab2e1f069cf\",\"/knowledge-medium/src/data/recentsPage.js\":\"ac275d68bcadf31a\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"920ad70601782e3a\",\"/knowledge-medium/src/data/referenceBlock.js\":\"559af1043fb4d250\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"c0707a5724231f8d\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"8e0f1a46af3fee1a\",\"/knowledge-medium/src/data/repo.js\":\"7b458c25917cb5b6\",\"/knowledge-medium/src/data/repoProvider.js\":\"0662e45cd330d238\",\"/knowledge-medium/src/data/rowProperty.js\":\"3218c075f19288a4\",\"/knowledge-medium/src/data/searchFilter.js\":\"3c550be6db0cbd7c\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"f0c3371604293132\",\"/knowledge-medium/src/data/stateBlocks.js\":\"1a0e5b16b6e93391\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"f31ddd4b1395bb67\",\"/knowledge-medium/src/data/structuralInsert.js\":\"f7afa4389349e4bf\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"e7fa915783cf166a\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"c0bda7c2eedc9161\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"00bc156a65589988\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"06053aee1f680148\",\"/knowledge-medium/src/data/targets.js\":\"61500ab0a08eeeec\",\"/knowledge-medium/src/data/typeColors.js\":\"d0d61b97da53ad8d\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"08c5e65fd5f740a3\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"66269c1a90ccc062\",\"/knowledge-medium/src/data/typeExtraction.js\":\"bdb4c616ab379e56\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"239126e1c9461d5c\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"3420888c84b667f5\",\"/knowledge-medium/src/data/typeSeeds.js\":\"a5b6243a65a3ac21\",\"/knowledge-medium/src/data/typeTagger.js\":\"244ff7288c344c38\",\"/knowledge-medium/src/data/typedRecords.js\":\"70b8c095298271e3\",\"/knowledge-medium/src/data/typesPage.js\":\"39f88d6330a93c81\",\"/knowledge-medium/src/data/userPrefs.js\":\"fc9b6f5420cee1cf\",\"/knowledge-medium/src/data/userSchemasService.js\":\"313938c3275f8aec\",\"/knowledge-medium/src/data/userTypesService.js\":\"39f03e397973c7fa\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"93503f30426eef52\",\"/knowledge-medium/src/data/visibleChildren.js\":\"7388190c5aaf6920\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"0ec4740b16eed3d0\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"f5d3e54dd4bb0dbe\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"7ad4829eace8656b\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"91528a781d2c90b3\",\"/knowledge-medium/src/data/workspaces.js\":\"ae964ad63e814c4a\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"3040c793b6380e21\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"097f3f53463626c7\",\"/knowledge-medium/src/editor/atTrigger.js\":\"64b0fd1d2ce0b945\",\"/knowledge-medium/src/editor/autocomplete.js\":\"34a4bc47d8a94f52\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"31c6d4f94953a745\",\"/knowledge-medium/src/editor/contentFlush.js\":\"96f83e905ab6da95\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"5d55c7bdff6af36e\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"d204694c0361fa12\",\"/knowledge-medium/src/editor/insertImage.js\":\"a4793786ccbed747\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"9968156fe0d231df\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"c96966ba1d9b97c7\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"2963c9885c218e0c\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"cc3cbcdffb27d4f6\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"771a042588104dbc\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"44bd31cf7fe2d9b2\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"271531bb54e7bbb1\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"9d2b189ad185dc28\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"9659f8a28c3a8756\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"4248d4a0f54d846e\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"fab8c788a4defe5f\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"bdd936aa59a2a71d\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"a6d8bc91c5863e3c\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"1a4659987f14e77c\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"056dc8bf7230d3fc\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"e52429754e7026b8\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"559d6fccd2d4e84d\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"4cd8a6ae4c6d4ed2\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"553a50028a6a8003\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"9f20c33ff7f83314\",\"/knowledge-medium/src/extensions/core.js\":\"94d8fac7531c9e06\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"085dc7460f9dc7ea\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"aece0c9ea549c2d7\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"2b68ccbebd213496\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"847474a4fb71991e\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"9ac74bd6595cbe90\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"16f3f8afecb995fd\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"563bc26c4abef014\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"4adcc6ca36c8e313\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"c9db8d03d4d90ff1\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"315d736863c38235\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"5e6a1fce5816acc7\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"01f8c6beb9fff11f\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"1e510f5b864f674d\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"3b24788919bbf79b\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"cb9485c03a551172\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"070b8e18d6a2d9fe\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"5c88864979716306\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"aa97ab383991c40c\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"26c733a345ba6df1\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"4c2676562a3e7cfb\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"040079d4dd37fcae\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"661e8930d9e5b7e5\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"131e12f922753d31\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"b3b9dc6701b0faeb\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"bbbc0a2ea9621be7\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"2b3ddadc076c498a\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"32681e92b727c3d9\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"2e61ac4f9388f84b\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"558735eaa1c2acde\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"fa4fd3f12fb1e393\",\"/knowledge-medium/src/facets/facet.js\":\"60660b028e90a937\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"28795d1bcbb54e35\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"5d252d4e32ee84ae\",\"/knowledge-medium/src/facets/togglable.js\":\"71072d33758fa0c7\",\"/knowledge-medium/src/facets/variantFacet.js\":\"51d91fe1e1bd261d\",\"/knowledge-medium/src/facets/verbFacet.js\":\"63993b0b6831cbab\",\"/knowledge-medium/src/hooks/block.js\":\"797cb1ced4be29a4\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"fbd9667e2dbb5882\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"32c5c183766fc9ce\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"daabba03624d53a2\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"27255c7d3fb6d152\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"2248d0a0a8d854e5\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"b395a6f3270910a1\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"11d86ed6a1d24db9\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"30e644d6b6b79dab\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"69aa8271cfa592f2\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"d7eb831ef6301e4b\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"a11b100c3e186ea8\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"8ae1f546d61d7f6a\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"151fc5de337ea242\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"5c89b59ed97c8c0c\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"6ed4f2ca32db83b0\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"0a7a6dc401c0192e\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"06d0b729d5cc8772\",\"/knowledge-medium/src/lib/utils.js\":\"238f40c379451b82\",\"/knowledge-medium/src/main.js\":\"6e24f5240116187d\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"246363f21e2c252a\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"8b8a06587d5681a2\",\"/knowledge-medium/src/markdown/context.js\":\"2779f0b15a4c02ed\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"cbf85f1fe5c4d7a2\",\"/knowledge-medium/src/markdown/extensions.js\":\"9f89c4c4ffa3d5ed\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"6ed31e92c68a5f1e\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"b20220f40bff4d21\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"6be56632c6444548\",\"/knowledge-medium/src/minimal-editor.js\":\"0f508b2a292ccc88\",\"/knowledge-medium/src/paste/armedCut.js\":\"738d948d61f4305d\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"e5b0e5caf57a7223\",\"/knowledge-medium/src/paste/clipboard.js\":\"1dd22092bc946488\",\"/knowledge-medium/src/paste/decision.js\":\"02a19508ea5414cb\",\"/knowledge-medium/src/paste/operations.js\":\"b51c8e0d673d2756\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"a0b55198ccecfac1\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"3bea08c9353da570\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0d7f0a838f739a6d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"c8ba6e6d447e4350\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"b2524890b235702c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"c9ae79e38ec57887\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"8e33f92252618944\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"cb36e03706a30212\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"ede34fbf8437318e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"68d23f731edb946c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"5ddc63336413d742\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"6b1008d10c1e5305\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"95a1c880952f1063\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"84c148eb256dcab2\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"7ed78fa63c376672\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d9f55ce56cfacf35\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"fcd9dd2ca44faa39\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"625aa25a6ee8c85d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"a0dad94ae4c46488\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"db296cb287e4b3b8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"fac38477e19c39c2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"3c8a2379efa95c61\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"31d5b87c869446d7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3bb7e07cae0d0610\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"5633ac8ac6a6f369\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"ffa21bb91bd56a7a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"54153bffac069797\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"cd5f19e2fe716b03\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"974c1b78be127f40\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"26219228ec8306fc\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"37a397176a32da82\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"9f19848deb9db49b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"92a73e0a8273fc36\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"03a00e98cb61940d\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"1fabb7508673f135\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"81351b73439a286e\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"5cd9ac2920afadc3\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"5e575cbc7a1d0a7c\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"77d1d566f97431ae\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"83a8eec97b9d0d0f\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"c30c5a321ce33f57\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"212d87b009c4e96f\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"f6d56d94c9519eb9\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"52ef0533a44d41e0\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"05d14b47af03950c\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"456ec2f1d25fc97c\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"18aee6f1286dceb0\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"60f66563b08dd9a1\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"4b45ef886e3c3a32\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"8f8b0373585bd3cf\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"32b3d5853b6b41c1\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"7d48550b95929ba5\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"8b775c917b3ff037\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"f3e7422cecc41cc7\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"5e3c4eafb09089a5\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"df71499f098c02bf\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"ea5fac8309b14c28\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"64d1a7269dc452c8\",\"/knowledge-medium/src/plugins/alias/index.js\":\"3dc7f279ded26e2c\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"27ec804f75cda0b5\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"30d01bef5252012b\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"229bee03fa0523e3\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"b2dbb1c9280f4561\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"6e774ede432d729c\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"b117b9cb7401adef\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"9f16c3b2935495c1\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"a45bad19cfa60b34\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"3e8af5e4386421a9\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"04146d37a335f137\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"7b6053e7a42fee60\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"beae8e4f0aa5f26d\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"982f6ba98a23c825\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"2434129715c3a347\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"74bd36ed08851631\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ebb5d262ab0bdc71\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"25bd2ddd5e5ae4cd\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"03fea11f891acc5d\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"97f87e9d915cb696\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"e91633b638e38fd9\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"f219e919760b70b8\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"f747073c075b008d\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"f2aca2345c468456\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"c2baaf824e7b4507\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"fcc1d3872c261bcf\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"9e7f0d259138f8eb\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"f9229a3f8feefd8b\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"aff7f7d14ca22cbc\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"d6399231b39ce7bb\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"0e5c9f26629a420d\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"baabbb87051f3a3c\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"4be4e04f27567868\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"3865dfb472d60669\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"550171c5fdeb7d9a\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"83724ff8a51ef284\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"42c517a9627a4d6f\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"9365d0271690814c\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"87f596589b55fc44\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"df39fe12a27ed7ca\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"7fa3cb8c9f6e3b75\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"cd7a33e06a802c56\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"99854417da039641\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"8b0b9267522a59d9\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"13abfc4450f06c60\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"1341737fe78cd147\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"b2395aa0791f10dd\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"13a7a1713716a258\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"d5cb89d7190ce409\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"819c167d113e42d4\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"2701871725c8c1ce\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"0ad84e3d95634e76\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"9550e9d3920ef2d3\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"399fb6cef17031fa\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6ee06bf641b84c04\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"6dd78c875f6c0c79\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"9412bf73f4d58046\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"6221c77d3fac8904\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ccdeb84ae9020666\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"ea6b450ddff4e257\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"3f15cffcc589fd23\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"ad5d893edfd54f66\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"d82998d3f7079ee5\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"2d79eae7e4a748ad\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"f814ed1510a3819d\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"c1462c8c889651db\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"1c7b75d7151c7376\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"14e28e9256836ac6\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"14ba084d693cb555\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"ad8bb88496b0a9e8\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"d30b0c1d8f4336e5\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"3f7b5a2f29e47e03\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"17f8bc81ade37a15\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"51e401e416b9a6f6\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"dd265e7141078d14\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"0a9bcb33553f4d1e\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"ac85e3875425e674\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"4e5b83f3285e5a66\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"e02011d03d023012\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"e6de2d36a224c1e3\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"83d3bb2507acc392\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"54b31b8da4c4731b\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"698691f0c74ae9db\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"82da54c7264315e5\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"a77ad1119e35ab5f\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"b2cb7ec7f7ab9ade\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"8405d62a69468bb7\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"20f48227a1547bd6\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"409dd8ad8767f4d6\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"d6f1b6b5e0668c14\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"88fff5513578de2b\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"075df887206798cb\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"fc880963d73d7aa3\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"bb274760fba81ec2\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"1bacc7c22996152f\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"dc40900df776de4c\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"a6e3c3a9aaf5a959\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"42873c9f31e70179\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"6f14a02c9c7543de\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"b55b3b70b79be95b\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"f1bbbd19b2c8af25\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"c2f2376a1d0c14dc\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"d677b41993341131\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"34494f940dcb293e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"38d5e907e7d164de\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"5cae4637fb69cbcb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"2932d9232735e44f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"b20a2b1c0150ba1d\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"ebb09400fe44a78f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"7289530ab2e68ca6\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"109f67f87a68a409\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"3bfc9d707e36aaf7\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"320d33cdeee19e54\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"75945a7c98e08672\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"f23564048fcb2c8b\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"a5b37e8a638c69be\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"11e87b26df3dea76\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"49e1c9ce28cafd3c\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"e4eb1f1fe7f07886\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"2037c79b825b36a6\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"e7286bffc4047657\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"f5cbe233a8b55a68\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"9c16de9a71be977d\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"f08b6fc3eacd48b8\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"46a66a29ec90f3fc\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"76afeb979b7bc4b3\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"db9a9b376821745e\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"bdb6f75f71eb5f29\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"5ca85b3110683356\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"2acfa551562203ad\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"fa8f8b6782295199\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"10e31570c6ff01dc\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"3eb23722f3b0a7f6\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"86cf95ab21402ac9\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"056deaac69825cd4\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"27959cab8b78a5e3\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"7f07a3d6eb33145b\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"e3f42563df912035\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"954d8ad73fd41758\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"13f532b091e1a84d\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"f4eda7c7fe90119a\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b9f27838e868e322\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"160d9ebbd761e0c7\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"83d47e45568a7630\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"a1cb5e8403b5e117\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"0206745b93d8a173\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"ae7021470e27c577\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"8385472e9ae1ae49\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"cc465881505e41a7\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"a2f42de47bde3960\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"c13dde2c998071d7\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"9b39447ef971b866\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"efbf45037e0dd965\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"0b2dcf67bdde5c3e\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"3066dd25804fa74d\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"c177d406588e6c34\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"ec6efc15b71c68b2\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"24127ccbf7c6f736\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"5e207fb7651297ce\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"40ebe5e127127791\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"76157e511d2606ab\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"7895894545b5d579\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"4fb08d83752dd95b\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"fc6b5b9fd020b1c1\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"5254bae4cb7e9dd9\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"fa6c9387b3de59c1\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"e08aaa14d1cb827b\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"4b6d65f9732418ff\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"f093ed5b6d68cea2\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"10165ac04977a406\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"e4ce28ad79738b73\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"878bf74b45c752b7\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"0b5b933a2d0a44cb\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"acded8151d48d119\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"0165383bda16a9f4\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"8967b99e9548c0ee\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"b655197b9a5ff6db\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"f0b9de64c6b37d60\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"d00cdbeb7e0dd93f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5807634d6764ab1d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"074ccd2ab288cf6c\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"cce0849b0078a536\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"854bd31c510b74c7\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a11d4d83cedf1227\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"4dedafc000deb344\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"c67fbc2dccba73e5\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"5257339bad3f73f9\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"aa9bad27ea05b790\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"3034c660967d535a\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"8a61f2f8860fb1f0\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"14291e7de20e0efe\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"625df32e6e436d59\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"c8ffdccc4a987c5d\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"26d9e1c1db7a8949\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"1838444f4f2d971d\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"3b8d09ea64943ab4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"14c31937a3bc16a3\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"9ab5c49979f7ffaa\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0862028f29e0eedd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"0ac7952f306f4261\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"4ce988a031414f0e\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"58d0cbf477f11854\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"9657fd6da61076e0\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"d4b93d911c3c1537\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"b58f336b2023424b\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"cfeed0e5c5c08000\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"08c05ca9a8db0923\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"e7c502930eda947b\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"97257e73229bff8d\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"8976f69815be3f68\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"d4608f19fc6e9e10\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"cde2e4cc18ac59f9\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"76f8950c25961c6c\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"221942d9b688ad41\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"0305f8c875ecfedb\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"3e2ea2dd40f8b4e4\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"33aa7a871666ac03\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"e0b661e9eff92f80\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"f8c0ccb559251243\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"7829ce7de9801113\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"564684d64c5ba540\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"44c95aad203910ec\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"58a7fa5237802b02\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"0284e3fcd5966bd9\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"7de9ba1e99291d3e\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"981c398470446cab\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"bfaed36ca37442e1\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"72a828d5339dad34\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"35e699d26328c9db\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"56a1bdd6c60f8e22\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"1384d577de184b1b\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"f136782154ea1308\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"1cfa2d4fd56337ba\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"501c57546b8b2bb1\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"2793b5a78a7b8d90\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"bd0a8ab29cdce945\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"8926ccc287dea9da\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"4b5ea2b5c88d8a89\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"cfd60ee3b35adb1f\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"db1fbdb3d5b195e1\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"208b65be934f4fcf\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"20805519e4fdb627\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"3eeeb87990c8493b\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"13334957beaa89ab\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"8917d1fa9ffb003c\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"6b6f13b1cb4511ab\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"d5deb4e36b306d71\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"46a84f02544f8d3b\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"65d73ae299aa3f11\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"1cb185bf9bba0a2b\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"cd9bdd051124d593\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"740a4d35d2259c19\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"2aa479fee4f443ac\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"11ae6e62cb96a696\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"f0144c2d721cb79e\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"d02697cb12872235\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"8de3b729c529b554\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"2455e0e0c44c5b23\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"2bfa159288ba1409\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c9d840c43379d497\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"1a9c12c11017bb0a\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"189bdcf04222173e\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"2e3a7f4a0c82b85a\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"bfed5ab8e78a71c0\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"d9f593d8e322af48\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"daadfd37fdaab270\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"e5f8497b7712047a\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"83f822c8771a34b2\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"e29a36785a18acd1\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"82bada8f315826f3\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"e306f532dfaa4344\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"2f63cfa4916e01ea\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"fba507b8704d98b6\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"6eae1151d008e07f\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"376162a78d085603\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"acd7ca2996312c21\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"52beabb3a49c463c\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"b96d6b2ea80357d4\",\"/knowledge-medium/src/plugins/geo/index.js\":\"5031f12bd3de2d63\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"4495694ee5bd637f\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"d2dda889c15606a2\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"736ddff261e18ccf\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"8a8f7b4aa217c770\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"3ce2eef234aacb35\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"13e527ffa7fa400f\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"3a55368fc3cfaec3\",\"/knowledge-medium/src/plugins/geo/query.js\":\"9f9c53d98a92f338\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"677d408b7960b37c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"2516a97ba489c07c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"7d20f53b737ed93f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f22b2bcfd1d8d793\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"f50aed594055c2d5\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"0bbaaf4d2af827e1\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"0749faba4a900451\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"8735052cf0a260d9\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"302d4dd537642221\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"4164b088c92122fb\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"7a1069a1744ff337\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"6ed854494f0d7b73\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"e73ebf4a13ea3734\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"aaf5bb4aa9d761e5\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"1f509f00205f4b6c\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"88d7aa73613d3eec\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"bf2a2fd005a3d157\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"ba3d814fcb45b91d\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"5631810ba7f9743d\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"7dcaaa0addac601e\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"2d47f72ff5146084\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"6ad4e268858610b9\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"3b11a230762d467e\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"9ad7d881ea7705b6\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"603e670b0c6e562d\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"6483b94cc3945bbf\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"b550b6374dd7b39b\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"9bb81dc5152bc239\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"140fcc2a6d20a386\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"59a2e3ae0b7e1654\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"3dd125d14df6c12e\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"9959473ed327dc66\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"0a6dc787dca8aa4d\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"bfbd9fbe38810b93\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"6c27c07a18bc1f1f\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"c74650da0b9a02b5\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"bfe12baf7fe0f01c\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"1a54381b2447c2b2\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"5020b7273365c340\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"b3c95c34eec39dce\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"6be0e73690add406\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"180b968a9585ba4d\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"ed11afb015fc391b\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"f22b7ea750c9d6cf\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"637ede427370db9f\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"aa0c7021592d223c\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"b95a9ed2e0cf3f66\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"f41b10019e541a96\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"2eb823dacfb14635\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"a41ea35b881fd2f0\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"8159b4facafef71d\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"e0df9aff531131aa\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"4d24e6a84234a03b\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"e122b214c7bba3b4\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"dd0ec9e004546660\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"3e253acdc1a2cd41\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"fd248ec62a14b574\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"e8ac61367544032d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"fe258b5197222a19\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"07ac5db9fbcc34ce\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"70ca7e0e9818a611\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"2c039f31e5ebec26\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"39941be4a12c5570\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"0cd37fa84b5893b0\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"c4d06a985c44a0f1\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f336c43bc80658be\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"ceca7c051fa8089a\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"842d8d00656b9ef9\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"fc7e8b4c9d85d6ac\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"3b4390d02e1d72c9\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"81b3b0f75a125726\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"9d0f8b41dd38d1e6\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"9e16c40f582eea08\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"43928b6acc4b9b84\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"104afda0bc79f82f\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"1fb9f1a12632abe7\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"79dbe5d3b46f3611\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"7a74eff2f5d9d80e\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"2b729c7ded4097eb\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"215bdbee325b68f1\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3d5f2e2c7ef3f7e9\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"18f01a1bac1473dd\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"9485394a98ddea8f\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"8b3c2ed1353ca693\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"9e313438cfb84759\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"30b3179d6c7a05e9\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"fbd78a4660c798c4\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"348ccb3639e179dc\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"ed5d5e3285201425\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"9969f467551417da\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"e2fcb1e8bd7dbae2\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"105fd10d4472d719\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"b2e98813383bf2f8\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"a7ca7466ef57f724\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"19e42ffaee5429df\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"dadf131224f6f931\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"19dd9094de5a6bc4\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"4df9c42aaf9dba7f\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"522740f176742120\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"98b7c9f491a07590\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"3714ed68edc7a653\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"ab98552fcc626438\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"becd39da61f52079\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"ae781a7140ddd202\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"02ab308cbaf6073c\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"d5cd9fabaff618a5\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"9179772c8c5c61da\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"ab57336a871add94\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"bf09fe6a3e31c758\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"ec354a5cdc78d665\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"907dad3e0f74d44d\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"7d07b0a4eadee2cd\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"c4dfcceec5114c27\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"193001b52759a8cb\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"5e70defe55dea255\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"2271000c90e5a31d\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"274afcb4e03a7819\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"e39a6a15703c67e1\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"0dc38040f53e2ac2\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"4452e30f61e1aa41\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"f925fdcdf3db92ff\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"ade93f0437d89457\",\"/knowledge-medium/src/plugins/recents/index.js\":\"8c7b9f2c8680bd94\",\"/knowledge-medium/src/plugins/recents/target.js\":\"cb9920cfe258cef5\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"e59d5521fad8b741\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"6bb65b88d790c36a\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"00ec5cc9ab8ee4ee\",\"/knowledge-medium/src/plugins/references/index.js\":\"0a61d1fcb743c63e\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"155d182578a53a32\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"a2796a51c307a177\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"868bee5c167c96d7\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"4c077f54046d9282\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f232a1e9500872c6\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"2f1d0f1dab921f26\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"87094b6b1d462f99\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"28505513501b7a57\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"500e43dbcb9b6e0f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"761e91d6209b0530\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"e732f598ec61bf51\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"9132ab3cfab6c82f\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"c464cad48a1e41b3\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"f5026fa03b64f036\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"4a4e645b87b5eb64\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"61512cc167ebb15d\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"945b3879c189db60\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"54f489fa484259e9\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"c0e198eeae219d4e\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"d81c1ca293949757\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"5492cee9175f59a2\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"931ce832497b36be\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"555b3154d2b96e9a\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"acbd1df0e8b246dc\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"d338b3186de089ab\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"f8b4ede33d4c81f4\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"f631955f005f03f1\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"a47d2834fd360f91\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"34ca68511566dbcd\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"89707d2f0c2b6b7c\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"635a591e7d87009c\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"573a10fa1a7974bd\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"befb64f20f902114\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"ce1d26fd3f310e74\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"a4262d9b06c23a0a\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"7b325a4b7746be79\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"824825f9fd2ffc40\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"dfc5b7cd1361ff69\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"9b2fe9a1a8bb512f\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"d0700aae4bb02848\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"ff13c9962d61572c\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"348f0edbd799dcf9\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"7df0682200d8fd20\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"b2fe95105b73b6c1\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"e97ce563c9e152ff\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"e21b2539d693cbee\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"3ac21d5eb15ef797\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"66653560b9554304\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"540bf81394188fdc\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"9c26e2a6fd0d5afe\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"5cf21b5bd98526ef\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"bcccb2ee2ece6bf9\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"d967b65c777ea2ed\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"f920a51736bf729d\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"5edbd2be06e9ce15\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"cedd9bd02efa1125\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"986d72136d17659f\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"2aed1333b6805e8f\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"89c51a89954e31be\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"0c76218db30b0122\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"5f97816b34668fb3\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"2bb72d99dfff1296\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"fa068609a6e2e48c\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"0473a70d1d649deb\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"aedcb7e558fc9224\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"de093a1cc3e2f3a7\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"cf09140d4d24158e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"6a59797483df4a3b\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"34c7ef8d7a796503\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"3e9f03fc4b5f58b7\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"0fc02a878a3c267a\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"0120dad38f73dbea\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"b7b251e826c9fe1d\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"19ee0b4ccbb6d78f\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"f80bc096c5611365\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"128fbad34595e013\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"b60339ff3241ce36\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"786144f7f9fd5d9a\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"153f63f02624e962\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"9e3cd660fa4fccc9\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"47c084135628a62a\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"794967b9326b9d47\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"f5e459cecad7d256\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"6aca0d2c76ec2f0a\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"1c79637db3fba4d7\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"5a77709144a43904\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"dc90c28a1c503229\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"600a0d6e30c22c25\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"d2ec0483e71c4251\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"f1d3cab0c69a0822\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"6448808198c935b1\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"bbe096933ccef17a\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"8bef1c19f30e6f0a\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"c4e215b02c1fce6b\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"c90c485ac752aa78\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"9df041f6055e4c4e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d728a1115c564010\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"0360fe142475cdc4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"34defa4509a710c3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"ea53bb37d8a96705\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"e37480d48b818538\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"8563010096722a57\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"6fa45491720e3314\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"ad8e0998a86ebee3\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"19f6fb1d0b6b8342\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"0de04017bb2a3fd6\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"ccb000b4a95038c0\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"6a92219c36990559\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"3db153e9d0b3e8d5\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"c4b3231f9f64d64b\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"d97235fbc6a2557d\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"15de89db10bd35b1\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"8b8f01c2c612c899\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"3ff3ad875e694ec2\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"d211550174750cef\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"786834d7add19e53\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"ed1a847e978c3405\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"652e684e1788aef4\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"3959d0bc69587ff4\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"da26224ff3022871\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"b0c780c495b75ce8\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"5aa0a3ee19dce6e3\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"4f0b78150fd41901\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ebb036942f96bf22\",\"/knowledge-medium/src/plugins/tables/index.js\":\"5be2681f1b38eb28\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"56e5fcc4067a977f\",\"/knowledge-medium/src/plugins/tables/model.js\":\"a35edaf72c9617f9\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d568f6453cdad344\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"e2a7b2dfc056fc79\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"c9c778ffb1da36c7\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"5a14a8a2c1f64a32\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"18787bc91798caba\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"f00a56f50bb5b6ef\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"efbc111ea1f97a26\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"0b3d7ce6e1df6ac6\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"96baaa8eb92909b0\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"6c6121e759537860\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"0474dc6eb5620dc8\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"4b8b2fe9b0113869\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"6783dd03bcf7169e\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"a7a384f6a2ea6933\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"874c5ca9165e59e4\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"28caf664bbfdad3c\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"ebc0d0d030310bfe\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"bac8ac88125df16f\",\"/knowledge-medium/src/plugins/todo/index.js\":\"d7e5f0b1dff01302\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"38249d1cdfeebe16\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"2f3124661da4238d\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"7aecc8eb0a2edb6b\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"fab755a4f3aa3516\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"1c2d04dfe73915a4\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"9666b8f16756d382\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"7c702895d74ab630\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"332a90661f4794d6\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"915f1458c689e4c5\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"87b07d093842ac91\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"31356b36df5dd905\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"edb6023d57885fd5\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"31a2889ded47359d\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"88ebb6ff518871d7\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"7c2fe31a7acc895f\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"7b93040df4b5fe8c\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"ac9d255f72cb94be\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"bdff6d50e661fd9f\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"b707142aecac7024\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"db1c277ad8bdee85\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"d0c516bb20fe3fc5\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4c6c24068bbf4062\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"5179a1012708c6e5\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"7cc636d892b7a805\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"6c222e2e5c52237d\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"4d9bcd6778f0e8a8\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"4d5345fa7e688cc4\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"1b1d397b1af1ebec\",\"/knowledge-medium/src/registerServiceWorker.js\":\"9d48aa06d49740c6\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"4cdcad1528865069\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"94ea2e96edd11917\",\"/knowledge-medium/src/services/authStorage.js\":\"64ec728cc4529203\",\"/knowledge-medium/src/services/powersync.js\":\"979eb2e0822d6942\",\"/knowledge-medium/src/services/supabase.js\":\"9ab0f850dbcf14dd\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"a7988e76a1744417\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"14cceb15c4814fd3\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"d4a972891cfff10a\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"c9b4f1022dd9daa9\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"6aec09628a19a562\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"dc1a7782850106a1\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"a393fb17dcbe5cea\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"20924b3904940dec\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"35fa4fb424505119\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"5e2fa3d11f7466e4\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"9247e242d0ca363b\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"ba0b5b3105be2db7\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"b3e97bdbab79953d\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"336d3003c5719ff3\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"1db830dc5a0fbf0d\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"590bcfaeabe41b0e\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"20f826f8ff3ed1b9\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"f9c5c516bc9f13d8\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"c55f21b954bd466b\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"efc94ca741e6b0fe\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"a25c039f2c299e11\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"41ef1b0e4344f538\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"32d308533f88be4b\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"7757ced68f886807\",\"/knowledge-medium/src/shortcuts/types.js\":\"64dc6648a91ecc42\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"ea64492064fb277f\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"73b58b254b958b5d\",\"/knowledge-medium/src/shortcuts/utils.js\":\"6e9601bcd5be5443\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"d2982ab7c6a9cff1\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"abaaa4b4de6f4cbe\",\"/knowledge-medium/src/sync/byteTransform.js\":\"ed5277bea81348cc\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"4db4d71ad98aea97\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"5702df89c45c7624\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"7322b64c75e003a9\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"ce90af2c9974a936\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"5684899dd2ed8845\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"1518ecc5001b6027\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"dbf4d854e3261ed2\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e6bf0171b9aa00be\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"271252d30b3191bf\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"a8396473cba8b359\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"6fb6ae127df4bab8\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"e872162c6e5fa305\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"fc68bd943ded25c0\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"8afcac8947fd7268\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"65151559705a1558\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"285b7ed0bfc940bc\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"d561ef5ddbcdc8b6\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f98fb1d9a0f9d10e\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"3f40f7fd7df095ca\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"398b761317bb4330\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"7eca90ee4a0a4f39\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"cfa7f3fa00abeb76\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"4925baa260d080a1\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"b433c1487285c951\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"b268b5a53874b173\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"6595079c54d0575b\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"d2eea2cd2336f7d4\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"d269e2a9fd7721ad\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"9fe12984dd9b6c38\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"49f3b5742c6fd1ef\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"2059f0f5437d7a40\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"9c73dce3754e9e24\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"338d01ba0b60e8b6\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"143448d71f5d9825\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f64339361ed35c31\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"017b99ef21d7aa50\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ccc2a76214bfbafd\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"b74aa95599548259\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"07bc8608dd4c161f\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b7e35dfa4271a83b\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"e9c2cbb2e94b4ea4\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"b391879a5b2940a1\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"269fa52d048440f6\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"64a5ea0bb92b8fd0\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"4c1c0880674c9e55\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"03eba3ea00f81e2c\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"e66abd9824a8927d\",\"/knowledge-medium/src/sync/transform.js\":\"b02026e99314fabc\",\"/knowledge-medium/src/themeBootDefaults.js\":\"96fb5909bdd5050d\",\"/knowledge-medium/src/types.js\":\"9eda14ea9116a213\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"c73e3bc80fcf4de3\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"17cd4c5e9a9e8880\",\"/knowledge-medium/src/utils/array.js\":\"bdfc5b244f587488\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"43b355f92c70769f\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"31e3108541198849\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"8daab31c71207eff\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"dba898287790bf4b\",\"/knowledge-medium/src/utils/callbackSet.js\":\"e794a52f91dcd5b8\",\"/knowledge-medium/src/utils/clientId.js\":\"15c5a83fd12d1654\",\"/knowledge-medium/src/utils/codemirror.js\":\"ce7092f45e30d5b2\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"86aa96b0dc92e712\",\"/knowledge-medium/src/utils/copy.js\":\"7684b9112d029aef\",\"/knowledge-medium/src/utils/dailyPage.js\":\"af1170797ebd4b32\",\"/knowledge-medium/src/utils/dbForensics.js\":\"1e8355727540424e\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"2a7565a7e7bf196d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"f8b33268602db8c4\",\"/knowledge-medium/src/utils/dialogs.js\":\"a2647c771fff050a\",\"/knowledge-medium/src/utils/dom.js\":\"759e1cd820b00909\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"e90edb58e5f57038\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"efca4e8bca98ec9e\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"10ee558bcbfbafe8\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"b4297d37b323c1c7\",\"/knowledge-medium/src/utils/flipSlide.js\":\"064c04fe1d90e653\",\"/knowledge-medium/src/utils/fnv1a.js\":\"b13115b3ba9d7f8a\",\"/knowledge-medium/src/utils/formatBytes.js\":\"04c3f1e8b8f05874\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"6e000c9ffef1dda9\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"a25d52c1a084e07b\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"d711bcc57f496b80\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"29796d52784ecb79\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"1cab06533373e938\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"634e81408316fa15\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"cbcb930fe07eea81\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"964d948b327240fb\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"83c0daded6999580\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"00529623d1f62fa4\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"809eab73b67b4f63\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"3b2e0d915a9334c9\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"a78fc9f36311b936\",\"/knowledge-medium/src/utils/markdownParser.js\":\"d52057011c4235ff\",\"/knowledge-medium/src/utils/memoize.js\":\"c1fedf9f6732a55a\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"463a03f8ca793422\",\"/knowledge-medium/src/utils/nameList.js\":\"07ef8eaad7e32265\",\"/knowledge-medium/src/utils/navigation.js\":\"dd6f09a845598665\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"4bf1c10acaeb9a0c\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"b6019dba60b8aa7e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"4a22eb12340e293b\",\"/knowledge-medium/src/utils/panelHistory.js\":\"5c691fed52e406d6\",\"/knowledge-medium/src/utils/panelLanes.js\":\"3b74de426d361abe\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"7afc71a640ae1104\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"b6442c037555ff07\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"edaaee6305bcdc78\",\"/knowledge-medium/src/utils/platform.js\":\"cfbb8fb93a37828b\",\"/knowledge-medium/src/utils/pluralize.js\":\"c9d042486047c199\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"f2a5371c679e3be0\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"5c4cf454f2246c6f\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"301d1c76d2eaf012\",\"/knowledge-medium/src/utils/react.js\":\"65f7a085d6043059\",\"/knowledge-medium/src/utils/relativeDate.js\":\"74ef316e88afd69f\",\"/knowledge-medium/src/utils/relativeTime.js\":\"613efb43e3c77ad8\",\"/knowledge-medium/src/utils/renderScope.js\":\"ba1e378c029fe299\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"e5e2659614ca62e9\",\"/knowledge-medium/src/utils/routing.js\":\"fd8aa3d6f20be12c\",\"/knowledge-medium/src/utils/safeMode.js\":\"bb9a677a93069b82\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"e3fa945d3af52136\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"bc5a8d6c87593904\",\"/knowledge-medium/src/utils/selection.js\":\"9a069dd967504b2f\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"af07eb5115f54b8c\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"f940f0959b1dcd5d\",\"/knowledge-medium/src/utils/state.js\":\"2dc89ea1db43e7bd\",\"/knowledge-medium/src/utils/string.js\":\"1caa68fabaed51e5\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"eb9fbe9d761b94de\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"2525b05904983319\",\"/knowledge-medium/src/utils/toast.js\":\"855369de690014a0\",\"/knowledge-medium/src/utils/toggleStore.js\":\"9a73112254ac13c9\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"fe49a87d5492c0b2\",\"/knowledge-medium/src/utils/userActivity.js\":\"f9d140ca91711746\",\"/knowledge-medium/src/utils/viewTransition.js\":\"1eb2d90d38511c10\",\"/knowledge-medium/src/utils/viewport.js\":\"fb9c3514b2399e76\",\"/knowledge-medium/src/utils/webLock.js\":\"6483084124151d5f\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"c6e82f8e1ab715c5\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"d299f8cc8296df80\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"cbdc19bf8001bce6\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"c11f33c9ea35012a\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"723fcd32414d3302\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"ba54cceef58323a7\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"98e5b0d235dd74fb\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"659b7fbf4359ea53\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"c29251ffa944e14f\",\"/knowledge-medium/src/vendor/react-dom.js\":\"476e0a6fcb9d1859\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"5e61cd8caa2cbf41\",\"/knowledge-medium/src/vendor/react.js\":\"0a49fd85c49b86b6\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

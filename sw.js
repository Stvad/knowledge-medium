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
		buildId: "bb28522a61ce-34028bcc",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"2f3fd367ecd3f0f2\",\"/knowledge-medium/index.html\":\"2f3fd367ecd3f0f2\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-HpUlVmg8.js\":\"0f612c7a78498d31\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"d1e8fd28cfdcf62c\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BE6FzX5g.js\":\"563500cfd9677f0d\",\"/knowledge-medium/chunks/FacadeVFS-DauyHyLp.js\":\"c76869145e4c45ef\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CJYk7qLW.js\":\"ffbebb225a23739c\",\"/knowledge-medium/chunks/MemoryVFS-COToT_KN.js\":\"930d06b2ade6521d\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-AuyZjSp0.js\":\"6797c60d166852ac\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-Dfcdnqrq.js\":\"81e7f9d592648f1b\",\"/knowledge-medium/chunks/Preview-DDQrb_sn.js\":\"62744a4a8e84f4c9\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-CjJtXYkt.js\":\"d09b45838892c4cb\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-wssz6rJL.js\":\"e432f047f03bd65a\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-DYtjMeqW.js\":\"6375070bc43503c1\",\"/knowledge-medium/chunks/freezeExtensionImports-9OeyeDxL.js\":\"853be1eeb6600cc9\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react--YFkHAWD.js\":\"39ef0e002963736a\",\"/knowledge-medium/chunks/react-BhAgWzbA.js\":\"392753d793df74ee\",\"/knowledge-medium/chunks/react-BokpjTgU.js\":\"f135f03e86b1e408\",\"/knowledge-medium/chunks/react-C8CgbamC.js\":\"74fc6e99020dbcbd\",\"/knowledge-medium/chunks/react-CfCcICVR.js\":\"beed5ed46d413826\",\"/knowledge-medium/chunks/react-Ct-NCWnw.js\":\"85335c52569b21cb\",\"/knowledge-medium/chunks/react-CvxURqKC.js\":\"2890bc077503e0f5\",\"/knowledge-medium/chunks/react-LVOc-jf_.js\":\"0babe63487208d43\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DLjR-CRs.js\":\"0b31ac946bbb5ab4\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Bt8gKqYr.js\":\"623a9b44d6a55fb6\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CmZ7gJkz.js\":\"47c44647d358b8eb\",\"/knowledge-medium/chunks/server.browser-D0dsc2k5.js\":\"45a7cf7dcc2342b3\",\"/knowledge-medium/chunks/textarea-DAUvaVJR.js\":\"4af09ae0e413ecbb\",\"/knowledge-medium/chunks/ui-B4rHBnL5.js\":\"2771136c4d8dafb1\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"a6132dbcaa29880d\",\"/knowledge-medium/src/appUpdate.js\":\"8315f3e9731ff7bc\",\"/knowledge-medium/src/appVersion.js\":\"d6ce737cf1027e65\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"f553deb5c9569012\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"d936442cf10e8df3\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"417ae9f096f7a4b9\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"20dc5704f810855b\",\"/knowledge-medium/src/components/BlockComponent.js\":\"4f0ad6766868404d\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"cbe01802c5c4d6cc\",\"/knowledge-medium/src/components/BlockEditor.js\":\"d945dd941537a0e2\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"a05ad8350367936d\",\"/knowledge-medium/src/components/BlockProperties.js\":\"fd1f3beb52f413a3\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"aead4b077672adf1\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"fbca3368936f6d7b\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"58c6727f6497420c\",\"/knowledge-medium/src/components/DividerHandle.js\":\"4ec616265d18159b\",\"/knowledge-medium/src/components/DraftEditor.js\":\"724278f4a40baff5\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"77e88af64702a44a\",\"/knowledge-medium/src/components/GutterPill.js\":\"2d96ce53b0d0eebe\",\"/knowledge-medium/src/components/Header.js\":\"5a3c0be83f1c8725\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1fe81313eb80d71a\",\"/knowledge-medium/src/components/Login.js\":\"c68a05fba14ea32f\",\"/knowledge-medium/src/components/SourceReview.js\":\"e5441f39095c4307\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"c865060a9e8722e2\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"3232a2c8c9f898b3\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"a0242f2a8aff3d52\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"83a2d0a45eb74a5c\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"0ea2ae4207cb85f1\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"fe9d8852c5b6ee88\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"cd67379a48a15f87\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"d705f290d7a3343e\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"46d4e9f786a5dde4\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"3db60d1a20e1ee49\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"637da99e7241ccda\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"8e206bc825bb4f50\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"b48c5f9d5238c04c\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"9b6a2f3365e8e09d\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"a3b4cd551919fdff\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"0976daf40d0b6c3d\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"883c6d89488f04c0\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"00001af3062f90bf\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"5b7054e91da503bc\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"fc484b1991f0efd9\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"10f4dfc267b65115\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"48815d0364aac532\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"514f7a5d2830da45\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a319bcdfb7f1e7ac\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"e41c388c2780df80\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"8d794bcfe9cc556c\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"27c5e96e260e98fe\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"1fb6db123dc02f5e\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"97af73b8f92207e9\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"cc4e3519d6082e7a\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"91f84697c44b7b63\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"3d4b92c07224229b\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"396b3a0abcac7191\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"5bf3acaea0b60344\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"fc73ad681ea14c3d\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"bd631093be889da6\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"7f9cc7b6682f9913\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"b957f14f6d02bc3c\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"fc9d7fb5b2e38a5b\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"d7a6dab3c6634cc8\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"0c6d4e2b48f419ce\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"0d1666d76fd0354f\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"488eeda19f344691\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"eae613dd33bdb281\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"ca38c3e131af3dfd\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"624896787198e82f\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"33bacb1c8089a45a\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"a94c3a3193a5292f\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"fdc6eaedc619bd8f\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"7995e18ef3781766\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"33bdc12f2a14ce7d\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"13e60333c7cade57\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"820a9536e87c4745\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"a5c03e5427dd59ff\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"2e9975fb128dbdc8\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"80d54ebd748dddfe\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"9276f6bbeff80813\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"41080efd860483a8\",\"/knowledge-medium/src/components/ui/button.js\":\"80cf813493916ea5\",\"/knowledge-medium/src/components/ui/card.js\":\"1ccd11211b7f580c\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"65b5d8a749b0c274\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"304a7d9f9ac40cef\",\"/knowledge-medium/src/components/ui/command.js\":\"d4efec6ff503dc60\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"871c28dfff98261c\",\"/knowledge-medium/src/components/ui/dialog.js\":\"101abcc0dbc60015\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"db9793cfd72a8e3b\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"fa0543890b492914\",\"/knowledge-medium/src/components/ui/index.js\":\"ecd8731c13318ab5\",\"/knowledge-medium/src/components/ui/input.js\":\"51d70e6fde7d1c32\",\"/knowledge-medium/src/components/ui/kbd.js\":\"f3ff35a3bebb9b30\",\"/knowledge-medium/src/components/ui/label.js\":\"4b7e2c67c55cd471\",\"/knowledge-medium/src/components/ui/textarea.js\":\"8f04bae9ae7befae\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"7cff3441a892518f\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"e51d43ef71262f72\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"4fb8369b77ca6be4\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"0aa22d24d5a5280e\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"b2f950c979bda0a6\",\"/knowledge-medium/src/components/util/error.js\":\"9d201e5566efe5df\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"e4ee50d03aa6e9b5\",\"/knowledge-medium/src/components/util/suspense.js\":\"16d7035e093b9d08\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"ad0ae56125414dc6\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"8e59653929b31c92\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"e4c3e39f662cf864\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"d80f3fffebbd0e67\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"316ceca4f3beef45\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"13521f96ce1310bd\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"f21f26cd13b0f020\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"a8172c11429e918d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0dbbf8587af13efa\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"4419866ca485cb5b\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"1f17b021e7c32d70\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"7a76989d0926d0db\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"78bc02a428be311b\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"e528258eece50028\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"a0ba33e794b1bc43\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"599b6cbe96a3ccdb\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"9e6bf5ec672cd1a4\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"1c2a3e97f2bccf85\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"ba183ac694d41c34\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"5c5227a3425bd448\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"e1b35f953b30b6ed\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"287e2871013baa6d\",\"/knowledge-medium/src/context/block.js\":\"b66d1f36bbb9434f\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"c099fc67dd40a712\",\"/knowledge-medium/src/context/panelControls.js\":\"6b6ec4d88cdf657b\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"f01483cfe79c0d99\",\"/knowledge-medium/src/context/repo.js\":\"2caae25befc0807b\",\"/knowledge-medium/src/data/aliasClaim.js\":\"238042076d9e609f\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"2ee02887f9fb9266\",\"/knowledge-medium/src/data/api/blockData.js\":\"4d5008cc68e0a790\",\"/knowledge-medium/src/data/api/blockType.js\":\"950eb09af8e33155\",\"/knowledge-medium/src/data/api/changeScope.js\":\"7d17c7e6c22ae241\",\"/knowledge-medium/src/data/api/codecs.js\":\"de6dd92563c32fba\",\"/knowledge-medium/src/data/api/derivedData.js\":\"ec23831f6e47ead4\",\"/knowledge-medium/src/data/api/errors.js\":\"523539c300f8deba\",\"/knowledge-medium/src/data/api/events.js\":\"1ecd1494e68721f5\",\"/knowledge-medium/src/data/api/handle.js\":\"a528808337f83749\",\"/knowledge-medium/src/data/api/index.js\":\"4bcfade8b621c56e\",\"/knowledge-medium/src/data/api/mutator.js\":\"2f421d896f9e9991\",\"/knowledge-medium/src/data/api/processor.js\":\"503756a6d12c1901\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"913f65ed7ebd17d9\",\"/knowledge-medium/src/data/api/query.js\":\"7dd144a956ef6f07\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"e9d1af5653391d63\",\"/knowledge-medium/src/data/api/schema.js\":\"a528808337f83749\",\"/knowledge-medium/src/data/api/tx.js\":\"a528808337f83749\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"b6b177f8b803a876\",\"/knowledge-medium/src/data/api/user.js\":\"b36d32c118ad6c36\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"3adf2562ffdf9a3f\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"1663f756463b10ee\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"dfd92b5578563ec3\",\"/knowledge-medium/src/data/block.js\":\"d876ed4224334f71\",\"/knowledge-medium/src/data/blockCache.js\":\"1f42690a1ebee745\",\"/knowledge-medium/src/data/blockId.js\":\"e35be4970df6e440\",\"/knowledge-medium/src/data/blockLiveness.js\":\"84517c822f1aa8e6\",\"/knowledge-medium/src/data/blockMerge.js\":\"aeb60cde59b75244\",\"/knowledge-medium/src/data/blockSchema.js\":\"16d6810263efd428\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0c27d60396bbb48f\",\"/knowledge-medium/src/data/blockTypes.js\":\"38a3cee4ef36f7d8\",\"/knowledge-medium/src/data/childrenView.js\":\"edfebe3f8f471c81\",\"/knowledge-medium/src/data/clientContext.js\":\"20633dc7a2d8e2d9\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"dd83aac996c1a70b\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"d32995850bc3fba4\",\"/knowledge-medium/src/data/derivedIds.js\":\"a6c2e20119798671\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"bdd6cf6fc06c40f2\",\"/knowledge-medium/src/data/facetBridge.js\":\"a88eaf545b81fe2b\",\"/knowledge-medium/src/data/facets.js\":\"28479f1db5d78bf2\",\"/knowledge-medium/src/data/globalState.js\":\"81a921c40fe72a15\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"7c2310b2251d7cd7\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"2963b1d23d8f174b\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"8f1da48436a57007\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"e7268c2ede000c73\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"ce4bec3234d6cd8a\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"b6ef2bfe546a3cf1\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"443e5c784aa0bfdf\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"239331c6db6d3aa6\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"cdf6cea5067432c6\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"e5c84ed2a955b191\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"cc8e152cd68744b5\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"6cef50361034433e\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"e70076b24e679686\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"b7ed6fc6f759223d\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"eb89808078717539\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"6ab73ec9ec9f3e69\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"22a167f6af9b902a\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"baf620d586839a5d\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"9b3e2bbd6a0bb204\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"d25a7f49cda73aca\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"f9789ac1677aa503\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"0412ecff97e8c2b0\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"65797afc88695f1e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"53c0d3184b6e1768\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"e0b8570cf419f591\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"dd7bd2acc7a91e9e\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0e68c1551f2896db\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"06a4ffff860326f1\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"243d44b71e4a200f\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"367529d1c17f5132\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"8c261c40106a223a\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"a9537eb46b2a9523\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"5cdf058fb1b49ac3\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"a5fd8f72bbc30a0d\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"a6d0b6226b8c1ff4\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"8c79bcf628330e02\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"1e7b6b31d6dd87cc\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"68de7f8226b1a9a5\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"7728defd1921946d\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"e58aea72c927e072\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"05f1ea0bbde2d9f5\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"bbaba5cc5d4d8390\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"6f2f3c79d16f6bd8\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"09256bcc7de90489\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"861baf2015923edf\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"0a7f94faeda16cc6\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"b4f6a347eaeeb212\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"5e2fb406c0e128af\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"812619e0287c875d\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"df357b59bc5e8b79\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"690d47b75e358a52\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"178fe05874744041\",\"/knowledge-medium/src/data/invalidation.js\":\"5a7ad94ec5d04468\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"7ef6308a546d63c9\",\"/knowledge-medium/src/data/kernelPage.js\":\"0468d6275195b9de\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"0c488a89e6526f35\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"bf3e26c4634e4c85\",\"/knowledge-medium/src/data/localDbStorage.js\":\"8bd97d0dbf9a9fea\",\"/knowledge-medium/src/data/localDbVfs.js\":\"e00b549ec69ac8ec\",\"/knowledge-medium/src/data/localSchema.js\":\"2f125296efa8c89f\",\"/knowledge-medium/src/data/maintenance.js\":\"0a1233053a9ffa35\",\"/knowledge-medium/src/data/mergeProperties.js\":\"8799d7fe28444171\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"ef6a40ba5000578c\",\"/knowledge-medium/src/data/migrationsPage.js\":\"9e7c2a7687fa75f6\",\"/knowledge-medium/src/data/mutators.js\":\"82e326d3d5bf3376\",\"/knowledge-medium/src/data/openEditorState.js\":\"b3d31e8f12d0e808\",\"/knowledge-medium/src/data/orderKey.js\":\"b134514eb04e5ae1\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"1a0253544fdca8bf\",\"/knowledge-medium/src/data/outlineSurface.js\":\"f932700f74b0b1d1\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"69fce2f562d84542\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"773a0a66e32ee59c\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"c64a9bc272490c4a\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"1d2667d57b072779\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"ef3e9f5869b56b68\",\"/knowledge-medium/src/data/properties.js\":\"85d171ca691b07f5\",\"/knowledge-medium/src/data/propertiesPage.js\":\"23a9fda1ac9611ae\",\"/knowledge-medium/src/data/propertyChildren.js\":\"79a4aa30e1599544\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"16c1cdc71f5b7b61\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"7fdfb73dd6e13c66\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"ee355306fe086fb9\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"7b1aa17e639f64b9\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"abef898527c38b4f\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"d39ac2ab561a4a87\",\"/knowledge-medium/src/data/propertySeeds.js\":\"9fceb65880df7321\",\"/knowledge-medium/src/data/recentsPage.js\":\"26c1814c6a7b68aa\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"f89d767cc3a3ed8f\",\"/knowledge-medium/src/data/referenceBlock.js\":\"0308f9c5b39339e3\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"fa41db2d83ce8279\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"a23278a9ab818e0c\",\"/knowledge-medium/src/data/repo.js\":\"9a09b50c6118ba0a\",\"/knowledge-medium/src/data/repoProvider.js\":\"57343e45e1dc9143\",\"/knowledge-medium/src/data/rowProperty.js\":\"496ff88717e6860e\",\"/knowledge-medium/src/data/searchFilter.js\":\"0926e20415c009d7\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"f3f7cd5fa302b157\",\"/knowledge-medium/src/data/stateBlocks.js\":\"efdf42980d5ed844\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"4b5cbeb836ae3291\",\"/knowledge-medium/src/data/structuralInsert.js\":\"2a1180db60bccfc3\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"736ac4adfd6b432d\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"867f6238bc7eb1c4\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"77ce938164ead946\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"2ad60ee0865c554a\",\"/knowledge-medium/src/data/targets.js\":\"b6b14a5a3d728482\",\"/knowledge-medium/src/data/typeColors.js\":\"fa88e0e89493f97b\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"a3450dcb2568338e\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"c79bb72fae805f27\",\"/knowledge-medium/src/data/typeExtraction.js\":\"656a64e57a05afec\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"285963af9b3a691d\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"ac0545ebef7c39eb\",\"/knowledge-medium/src/data/typeSeeds.js\":\"9424c0b90f57455d\",\"/knowledge-medium/src/data/typeTagger.js\":\"8dd3e1d8a0fb3116\",\"/knowledge-medium/src/data/typedRecords.js\":\"a13438412289219e\",\"/knowledge-medium/src/data/typesPage.js\":\"70845cc36acef7e6\",\"/knowledge-medium/src/data/userPrefs.js\":\"f1bfe0633f456d7f\",\"/knowledge-medium/src/data/userSchemasService.js\":\"d5674f27498754cc\",\"/knowledge-medium/src/data/userTypesService.js\":\"b9806d871defbf0e\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"eb97ceb8c957f3d2\",\"/knowledge-medium/src/data/visibleChildren.js\":\"a83b3e94ecdcddfd\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"51ccbdcafe42c514\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"06466efe5f87e8fc\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"d4d85d129be2abf5\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"51a850c1e90caec6\",\"/knowledge-medium/src/data/workspaces.js\":\"9a25f7308337dabb\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"7431d16535658aec\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"a536da961384f018\",\"/knowledge-medium/src/editor/atTrigger.js\":\"e804a9c6f7370ff1\",\"/knowledge-medium/src/editor/autocomplete.js\":\"dc5efdac2eb7f50b\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"b5d1a31a1a8be41f\",\"/knowledge-medium/src/editor/contentFlush.js\":\"10d466a879deece9\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"60940870822fd4ea\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"ea8118f198df3d20\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"c460cf179699385b\",\"/knowledge-medium/src/editor/insertImage.js\":\"ebf512f532b5f6f1\",\"/knowledge-medium/src/editor/openReference.js\":\"681aa9c5fb2c885a\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"f3fce99699a6a169\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"e9b5c075f404d271\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"1f4228b60b4fa36b\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"5e0cdfb638c9199d\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"98c8bb994852facc\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"6b85dcc34f5745ab\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"aa7f507c154c5805\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"c684e3f09decb2ec\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"93fd97c8d725636d\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"9d672c389941d539\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"e43467dadc33aa3d\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"ab953c1ae308c2e2\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"b9f69fba0ac9d412\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"cf17a25c02ebf78a\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"359454641f1ae143\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"661f74b5c523edf4\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"efe7a1bcd5286000\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"9e83a66ec83a2f4a\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"8ebd52d96450e526\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"13e0221177fd341e\",\"/knowledge-medium/src/extensions/core.js\":\"099086b822e1c235\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"e02c73ceb3adc12e\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"7465bf3f6348b733\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"98d1e85741379be3\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"e8f2443e1a7a0725\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"7e41956d729f1f00\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"063eea44077ed17e\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"b192e8c60f52016a\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"4c724dac74a0270a\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"5d9132be576109f8\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"3bc736601e2d6263\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"dd531faf7f60bba0\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"72fa80f6675ed27f\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"e8087a1c5d92720f\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"899f860e72caf4f2\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"7d9d3ce9042b86f6\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"3d80267208cb5a6e\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"6b8df2dd229b1afc\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"8bc064b48c0d45e3\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"71c8cf0712d43dbb\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"387c764c1e308c58\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"48830a0718d5150e\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"ff1297b36706349b\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"25c72c1d48999fd0\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"86ab493e4eafc045\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"63f20b08bb06426f\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"2dc2cc54ffadf706\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"2bd1572f51a11b2f\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"29a322d5e07a0d16\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"701fad5e0ec86c60\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"68877bd0d7151556\",\"/knowledge-medium/src/facets/facet.js\":\"faeeb76aca3e3b14\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"61801df2e987a693\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"a6d61fef3c272969\",\"/knowledge-medium/src/facets/togglable.js\":\"360fdfd32fbfb034\",\"/knowledge-medium/src/facets/variantFacet.js\":\"59c9e1357984ddfa\",\"/knowledge-medium/src/facets/verbFacet.js\":\"cdb1e236a4cf79df\",\"/knowledge-medium/src/hooks/block.js\":\"c6926a4a53b9ea4b\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"1e36d0a3e6782a78\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"86e541dd074a6c4f\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"8a61bc27b73f95ad\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"f46dd6353d50114a\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"9f821cfb711e106b\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"86ba86d73c70d4b3\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"5c7973e7f6a3b9c9\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"e838a3b6fb061443\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"12def1212e6d6902\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"4a82d3971d2973f5\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"b71afa2756a7d427\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"888649d845134edf\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"98085d85b31d8cad\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"b44ade0041f2cab5\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"8fd368e4f8c02ac2\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"057e54e38f1121b4\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"e5baeb894f165651\",\"/knowledge-medium/src/lib/utils.js\":\"d34ca3aa5d8718c1\",\"/knowledge-medium/src/main.js\":\"29d38656c2d13d7f\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"78c2a6bc43f4ea68\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"1021231be92a8434\",\"/knowledge-medium/src/markdown/context.js\":\"dd19130fe07e1719\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"e19982cb07f7ed2e\",\"/knowledge-medium/src/markdown/extensions.js\":\"8cb2776e1b89c6ee\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"824dea2ba0970654\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"6d4b555f8dae182c\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"cab56f23ca7197e2\",\"/knowledge-medium/src/minimal-editor.js\":\"d234d02e0f3a699f\",\"/knowledge-medium/src/paste/armedCut.js\":\"9f615f946a659dfb\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"ea073d7f9a4cb978\",\"/knowledge-medium/src/paste/clipboard.js\":\"2ea3df41d477bba4\",\"/knowledge-medium/src/paste/decision.js\":\"f6bd95962211ef56\",\"/knowledge-medium/src/paste/operations.js\":\"9973e3c11b77ac5c\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"620b70d7c93f2e7d\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"03a11a927a0622e1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"eb3a7f5062c9f8b2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"5dce1a9ef86cda3b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"3db561810f9718dc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"19df5f49b66eaa0e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"398aef26f8600a7c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"8f2cadbd232e3be0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"048615cb7954744a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"5299b990ae7aafc3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"da80c2b29ffe07a1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"41d6184fdda8c40c\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"78c4028914c71907\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"f35f96869079c7af\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"eff019015a363eb9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"ee511cbfba22964d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"9337b4ddd3e5f9ab\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"01197e0ebb1185f7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"15062bd7713a2326\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"e8c1bdc5ffd52863\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"16ad66e58144ae50\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"a60e05b38d7417a5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"47cb4b37e17407ee\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"2f411d7499733d57\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"9c6b8ffbd1852c59\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"05bcc82185aee965\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"5871b100aafe2813\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b9778d1dc879cc98\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"d29d2a6e8cdc0963\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"4ed328ab28262030\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"2c375eabe68f08b4\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"c8788098279235f1\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"83c9289d9ce339b3\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"fbd697578b1dc4a2\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"626b4e8067873d91\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"4a3f66b686ed7975\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"cab14645c7dc15c3\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"fa1ba08beba4bfd8\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"a20e31bcf57fc691\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"3b1aaffd20cf61ab\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"7014d517d0d41077\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"f830c402b496766d\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"21c62b4ae1099bc2\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"1666fef16695e083\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"a807db0774fe9833\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"1baf0d2d1b9594dd\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"9eb030923e0a4bb0\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"05ad3ec9acfcaaf5\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"0882816660793d45\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"8725a9520769156c\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"0aa3fdba4a049a5e\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"b4a173a5d2f71e5f\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"95791333ca8f9b27\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"5c26b101a9c421b5\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"7fc60ac1315c1dee\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"4cd4a6cf8d6db36e\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"c6a3cb7da4dcde78\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"eff70fc67c840a6a\",\"/knowledge-medium/src/plugins/alias/index.js\":\"b2ab1fb488300be8\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"a98674dea23ec4ac\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"379de880e27ba08f\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"0648c34f730e4979\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"621ba0414a7d0217\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"5eac19fc75a20eff\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"9f07fdf0af675e77\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"e71d3d796c30889f\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"dc592b4f69c9a331\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"3a89a633ade7b95a\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"73a56b59a2e24a6c\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"cb0a7fa14d1e4f13\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"7b4b8286e898caa1\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"45994ce83b3cba33\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"b3bc2be96b531071\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"c097d557361c3399\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"d59431d71ecfeca3\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"d8cecbd905ca6b92\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"42e5454cb8228075\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"47f35fc1d0b4e704\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"d21aaf6b0cf2a209\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"31c79fac32ba3d66\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"e5a778b60e008e5e\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"3177f22252b9ede2\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"5dae7fee3f761b04\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"c5d51e76fc09b03c\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"5064bf89df6511f0\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"85e5767904a18cc3\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"dd6abcf40450406c\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"0ca9b7a919694f4e\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"0dd605eaa5cfa0ba\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"f706eeec13f6b734\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"1189e186aa686e63\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"0bade4c7df03b3ae\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"43443dce67889130\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"2dc2b42b780b62e6\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"e5411ca5c872594c\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"c3964de24890627d\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"5e0147ce56fe2e11\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"e8ba34165beee299\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"05fcd1fc3138a2ed\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"6065818b172f3543\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"c3e78f38443ce94c\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"4e174424124e709c\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"2508cfdcdee81136\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"f677485dac441b9e\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"d5b6b48144172d0d\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"3566efef12c266f7\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"14e42d4f82d29dd4\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"15039bfd10038b01\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"3c2456ac111bcb7c\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"c77239c87b857bdc\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"7a8667a39cb93fd5\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"1190344dbe7ef3cf\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"bddb041d0e3fea84\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"fdb1e0030ae06c30\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"e86b20ae7c277099\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"8b66ad91d52caf1e\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"a11a67bafafc8100\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"6dd0c5ae756a6d28\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"d0f4c89602d64e6c\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"39ec1890b5a38d6a\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"f63fb7110ef22457\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"883841cd7511f5b6\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"8b498ff10b03db9f\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"9988bb493963ce4a\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"992db58eed90642b\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"250144281ef333dd\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"2045cc15cdfa1172\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"cae079c84b3a66dc\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"5d87cf895607e8ba\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"9e800553b7b6dd37\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"4bf3c2546d561ef6\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"5f4af8f9394fa71e\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"36de7a0abd363d83\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"45c9ca84f55b2e2b\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"1ee4ef5279e8cb0f\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"7f19c387261811b9\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"703235cd342f5468\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"6c0e328b67e52b46\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"6fd3d9f996099c37\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"9ac68d16ad7b9734\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"98aac0bac2be85da\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"66f4258b194bc3b7\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"7db980e2ed4e78a5\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"69ea93229403bfc6\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"d6e0b861fa327964\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"a51345c7db6c3962\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"8ad9c87b7174fd6f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"78ab844f0511355a\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"aa6b00e34a5b4858\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"561f673b0b3960f0\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d7d0e252d765433e\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"4e349eca5c582202\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"206f5fc5e6442614\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"079cadbd51d550ea\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"405a179d447ae127\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"a1b2003e942195c1\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"90b42f914e08bd4c\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"3ad6b5a3dd332634\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"f9a2da28fcfc12b3\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"044c9e23be6fc1eb\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"5be0d351527d1048\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"5bff5a17c129c518\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"071b7e7b7543d326\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"cc659acb4330426b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"6f18c3a99ea2e600\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"3d7864e36b36d5ff\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ebf27df09a52257d\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"969215105b54a71c\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"7b8b5e146c9ceb71\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"6ab4d682379519ee\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"917110da33931bbf\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"8e115b2805b1a995\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"a04484dc5beac3f7\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"134ac40dbefec79f\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"98a091102c428d67\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"a8e585d20dbd50e4\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"8ec2814e5a274b31\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"627b44368ba2eb80\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"215279aa212f0fb0\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"67d92e74f10a0384\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"7e66d8a3e25cb8ba\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"f30032283f905c4c\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"bd6b53e34e2066de\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"3a27cd7ee46f3f78\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"2cf6d0c266858cfc\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"c14da5d46829c7d7\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"8399673fea7343a7\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"7332d5ac1c821393\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"a3d0fc908d88b833\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"4833ccda1ec3c0e4\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"2e3875754828247f\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"36d0ed45857a0b0c\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"44cdbb857159c87a\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"dda64d236990305f\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"658b0ba8453237c1\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"f10a2ce6f08684ed\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"3fc0c78ce2e7db9a\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"b684ab1bceeb552a\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"9293387ad94baa26\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"9e003b5a2a7c9950\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"207711159f0b469a\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"0891e77f0b7fe1af\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"4282dcaf34da14df\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d8c36b9d2620302a\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"8082e17836df938b\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"2884d3d4c72afc9d\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"072010fa43140a11\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"64bd8054badaf2e6\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"330216e298b8555c\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"9df370d6cd3dd607\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"25c02b378abc4d15\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"d0fa0a115598faca\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"3775c5818fe162cc\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"023837ba411d5b58\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"380f0f59c10e0c62\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"48332e0553da26a9\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"6f01977da71f7567\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"6cea913a10aed2f5\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"353690c05e76599a\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"f3034da8e4ca6ab8\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"a5ab27f4c6ed5c75\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"68d8b5037a24dade\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"d880f6a9eb858246\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"a830c4dee72884e1\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"0905e27c98d7ffef\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"e0f8fca58669214f\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"e4316a3109d1dae9\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"d52ac0e715fc6e0c\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"d7277f6fd1c139c3\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"3927a3efd9084649\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"5da242fb8e3296d1\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"139301660ad2bc38\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"3901008796218eab\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"ed04c5f40174d0f8\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"c0b1f647d1e4642e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f62d8b8cc4607cfb\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"3a8dc340ef24fc69\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"c86e82446eef288f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"a0da9ec057e02d78\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"5c080cd11e909cc7\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"7a0ba298655196d4\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"12034d1d6341e176\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"cbac916b4b517f01\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"2096678087a8c454\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"013d032d7a4e8002\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"218f148a100b6e61\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"31b5a0bb562d5527\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"583808dad2428bcf\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"3135559f49eea71a\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"8c28c700dc8b3cf4\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"95683fde30836c6a\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"e8cb56405bb9d1f7\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"5fb837efd4b7b15f\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"45d71bec8fd532f6\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"bdfa81d31598a80d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"3ff4b75371759513\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"afb23acf789d6a18\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b55d6bd67b70da91\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"141e2dd38d872662\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"81b9a971031cc2a3\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"4bf77c55b5e895b6\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"875c47ecc9d20bcc\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"45680d58905d369e\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"8dbd620f5152bb2a\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"5306e79afffe7f4c\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"36874e45af095b4e\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"47d0fdbb7b993483\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"f1ac6972e37b1a91\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"0e3bbb09888a2eab\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"bba09e247d505d95\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"98b86c39d8b5afee\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"8b8c630d3154691e\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"a3b137175e719896\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"7352ee85370ec250\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"08a09ad82039de0a\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"0d7271a5df0929cc\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"b776c21e05d7d6cc\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"a882d92295e822fb\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"019fb6d2321a4e36\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"6db77d93c3903d04\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"0beaef1ba70751fb\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"d665bea171331666\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"8f7cad39370dfbaa\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"fbf83dcfc8482a4a\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"2d7b4de1a93f0917\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"2fea5e081243424f\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"beca9e587fd0b20b\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"fd4cce1d19c3ea44\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"36afc8212c522481\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"12fc5d38c1a0d4df\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"b1bf9b5e49de9962\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"de6c0688672a31dd\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"172b920c54b1d7e9\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"eb75dc71e987dcc1\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"e50fb1e1e6bfb9dc\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"199642b5374580ae\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"b8532c17895218e7\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"c8794eefd7607bf6\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"b02b20e0db260dc4\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"d536be2e41e8b885\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"946a33dd9c95154a\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"4f74058a2ec10a7d\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"f935a5e73c18d8c8\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"2d6285b8d2cde510\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"5a975274afcf4985\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"455e0018e38bc1bf\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"1bbe41ff864b4134\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"28705045c810f9a1\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"e3e17c185910629f\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"bc2ebd22ca772c5a\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"e2c72c06334d119e\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"398110b4e174c247\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"6ce4d3c8c43c637d\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"2f456a57a3f82dd8\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"5081abcfc4a0f798\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"0b2a5129531a9be3\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"9c2bebf56b9d3b0e\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"6386c3a03a1bf3f9\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"b7ddc63e4f90ab72\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"828ad05fc9824e5c\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"22451986bd2fc852\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"904fa480cd7c4db4\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"71024bcf7d943000\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"2a01de028cc08f9c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"c4295381cf974426\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"371f1b187931b1c7\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"8f61043e79ac8c88\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"32dfb1c0240e0a98\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"262067fa515d0f9a\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"16ab2337aa9c2fe1\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"d796b685574b124c\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"b41e55c7dbc6fb87\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"d635478a574365c4\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"e027bc788979efd4\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"c1ca1dd2394b1af2\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"0ffe6b41ca91842f\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"dbaa6442f6a5da84\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"c4f0a239be1bfc73\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"930ca37f49bda112\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"ffc5592a5b36fa0f\",\"/knowledge-medium/src/plugins/geo/index.js\":\"68c0978b7ee2070f\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"604baeb639fdf4bf\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"ec7901a96da10c0e\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"783cf6de9f3d782f\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"6f6016ce21427d26\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"a46bd8f58992742b\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"0cd669abf202c168\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"ba3fe90ed8469d73\",\"/knowledge-medium/src/plugins/geo/query.js\":\"f42d71d0ecd1a58d\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"412cf30f41bbab5f\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"2739205206637c80\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"9ab5e8cb9c65f151\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"2007a4797c1d029f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"5b057915fffcbb01\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"3eb6f6fea554e52e\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"8af67da06c07f308\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"64ee48e39d7a3e1e\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"153ed308771d6242\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"ce85082569158635\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"255eb3d75de83ad7\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"326c408cbe4550e5\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"84a72ef57f21c864\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"53c4a4a6e767634b\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"b02a4701ab814d35\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"3221809ad0963447\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"6683e6395c364ad9\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"7d5d706d69713025\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"3179d22b02baf49b\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"dea6f0f05c510d61\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"8e751d44c94a8b85\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"cb5a9f8c272ab3f7\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"b65199d9afe2b606\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"cfcd9d9c4d99c526\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"b6decb0a1b9d57a5\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"4e639dff5cf06035\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"ff4e8009251d3c35\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"c21a985eead2ba87\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"a439ad97b9313b82\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"4923c3cb569ab09c\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"47a602d6588da9c4\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"a15c84a9afcddd26\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"53402231446cea6d\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"f1d1aa2cf26358d5\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"e61ba7859809b0a8\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"8d9c6b2b7b84173e\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"e01175bf431b2072\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"931f49af5a39173e\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"3039ddf810fb9e25\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"a53d595d9df6d226\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"afb5c5f61f99f8d1\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"5412b459c965a757\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"972c0f3628bb6693\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"c665828885bbc312\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"5ac17df18c102c1e\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"fc31fb50bef568a6\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"6af1242c9dfd0cf5\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"7e42088498e007de\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"a845ce355e0a529d\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"4f1b880bd911e378\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"0af459398f50ee55\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"f1a1dac93a92dc6f\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"44f364b7ba2dfe65\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"b51179a96a71990f\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"0bfe68dd867771a1\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"33285259c3b597d0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"75c90bb35366641b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"1202bdfa388cb344\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"52638b6674cec5bb\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"1b1986319e82d85c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"688ca4c5ca2a24d8\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7de898db7e372f5c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"465e377d398aab1b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"01c6eff533921db6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"44b743d253f154c4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"afa289c9d1e1377b\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d84c1ab19008989a\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"de986d8cddf0bfb5\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"5565b1ec4bdb1698\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f680a849df024ffa\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"ba1840b654ce8ab0\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"f2803eb10fe2f66b\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"4473008aff3920a2\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"e63cd5cddb223426\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"83a46cfdcde0a82d\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"2f1d72e530fa3bf6\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"d9379bf7d5d91792\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"1597be43be7be77c\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"73a23f1d28b7ff4b\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"2ccfccd42cd59eae\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"61f42a6bbf1817cc\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"5ab7a6264d7a19ee\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"0e46e3b284d2b6b5\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"e3e57a791ce0178e\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"1fafc6361580319b\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"d931871b74e77e19\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"95f9b13e7bc3d1de\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"bb2a0bcd543a2ae7\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"0c935a04bbd270e6\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"d6435e16dc29e2be\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"576affc9ffc59405\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"24afd8bed2593caf\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"4db2e71fa14eb9a5\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"abc2aea8cd3bc59a\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"9479a7d4398bc587\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"09fb9193fd27da5f\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"e6bb93803fb143fe\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"24fbb87ebbbedc4b\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"16807c3c97fb86c9\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"ea967d2f17cba40e\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"f097719c07be061e\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"07ab76306b3f7a23\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"cfc0b35b9232f687\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"9c95f7258e45a947\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"c9361382b49414b4\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"93087001ea40089c\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"709fd1824048d7d4\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"057d6bf84955cc7d\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"be28c7a10f9bc744\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"36e3e5104dc40d32\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"fd11bb7aa29c1da4\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"58586cd3b588fb2e\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"f47d0b92ea539eee\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"b91196bbd479e46e\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"178eeae196b562ba\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"ac0146600f294fce\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"9e944150c67574e5\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ffa63a1f43d24bd9\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"0ba28b6ef9be80dd\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"41481b6a39e44672\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"efc47c65e5804799\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"e7152f88a5949414\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"7aa48991e3e999dd\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"720412ef7725e309\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"c79ba3ecbb2bd13b\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"db77c26852af02d6\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"d947bf2480990208\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"388970267338c9fe\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"0debd8a08381c994\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"de4f01cdc4121afa\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2e4183d3a60f79fb\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"bcbfea049456a0fa\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"c4bffa3e21faed66\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"2d11ae2b76c9317e\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"4e5ac916c6653ad5\",\"/knowledge-medium/src/plugins/recents/index.js\":\"f7591c3bed82955b\",\"/knowledge-medium/src/plugins/recents/target.js\":\"856c7ddb7c24b089\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"bef8b4fc5d8e3abc\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"8acad255509b86ff\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"0e41be423bc63a1e\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"6db06807ca87deca\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"1027791645b9d1ad\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"429f0f003acbe163\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"3280d6c873f6f4b7\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"0f042c9cf15c39d8\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"28afcdddb29788e7\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"d44cd4ac7d2b519a\",\"/knowledge-medium/src/plugins/references/index.js\":\"ec2dff40ffd578f1\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"cd2859cf0365e534\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"775854bedc797887\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"5d4c4377f38447c3\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"9affedc7ada71c70\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"c3e689be825c9bf5\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"4a86ca6e9559021b\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"5cfb574d4da37330\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e1caba246807b7c4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"c6baa2445879d374\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"5e10da9b979bd905\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"cc1b3daa1e770b7d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"3a841c893bf8b9a1\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"1ac3299cb36f2023\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"71d78a2a50631252\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"0d24b7402a13d123\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"7e3017e4e515a0c4\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"e3d8e06363f5a2bb\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"b4892a9e2eff4a27\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"f798656bd4975828\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"b19839e0149a3284\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"6d58ff3c7d1671f2\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"50339ebf3895ba9e\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"30d7ddd0ac046231\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"84a6cbfaf007e632\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"ed7fefe368a86b36\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"9058200adce10f97\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"25f8b9c1f2d11e69\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"78125cdfed373dd5\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"1283a15dcb390755\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"d6724505e37f5963\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"04784b12e59a6b04\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"af091792e48e0e11\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"abe273959f648545\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"c1f9e6d837b92d52\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"8aa879e594a870ac\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"0441be63a41de78c\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"8a04044b9d80f6b0\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"6397debfeae6bea8\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"4dc8d3e144fa8842\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"6b6bbd1bf8e56181\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"d8d42a48e48f5f26\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"8863bd8ca652b545\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"4f396808db683919\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"1ddc24f4b60b8a5a\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"cf45365c23751c46\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"68acaff2e4364456\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"cd0fdd57d4f43677\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"2b66d23c974e504b\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"765ac9212724f703\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"0899bdcf6d520ddf\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"9e4db8f97fda1825\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"73a493ec6f45be5b\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"bb792954f9d26e2d\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"65b7ddc521f1c7b4\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"0177cea0d0e855b2\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"ff56af15925a3b0c\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"00bbf27b905924b2\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"eed807f433566f1f\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"19e15da1aa11a8d3\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"550db1ba4033c022\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"561ae9f27198b721\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"cbe2ed4cf7f2bb0c\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"7e13ab2a37b6373b\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"39963e86303aff91\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"ae39c55ad8d3a37b\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"68c6410635fa9402\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"7307cb9867dc7af0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"28ce7de382647f3d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"13c1b68caf8f557e\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c5795e9626c35e19\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"c6e28536a30f7925\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"4010add9c42ec1d9\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"88a78baa3a16629b\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"476f4053b42e096f\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"316edb0e98d82b80\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"3dfdc6648aa4fa16\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"64ca45d574325735\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"b202363bd0f533c2\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"c078a0e165160ae4\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"f4904cbe34e07525\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"dd7319bf11ad671b\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"087cde81a4c29f76\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"af9641cb132624de\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"c1ac40c6ed6bea20\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"c8a884990ac33773\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"5225d1214ca53f95\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"8885126ae066f27e\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"ffa303a0d405f845\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"6c72c82db2853b53\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"89a944373a5f5bca\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"1314eebe14687ba2\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"9d17128a50c730b6\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"451e4031412e2772\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"c76996e4a42c8b45\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"a7c63b235db8dc4b\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"7baf12c1058926e3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4cd7498e2e3f0f33\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"1992cce6caa444e6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"4cb1f62558268514\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"d1af04c9c0baf1a8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"69966823832dd334\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"2d993d2064261db6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"aeb8dcbbda1b3be4\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"48fc43506f9fe57f\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"e1462c72be9e8090\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"90112086ce3145e3\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"798cc5a61c9852c0\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"4b130fe8ccf8c1b1\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"f7779ca2bdaf1398\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"48536144933cce36\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"dbb0b39a832ed809\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"5e379ca95e781ed7\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"fd4a584a39f0c8a3\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"caede1da05781c7d\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"31bc6761969012b9\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"b2fedad9c5f03818\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"8408dafa645c08d8\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"9fe3b6b3a51e9fea\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"668124678b213680\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"4072e26f8774efb3\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"02b04637621c7bb8\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"f89212bf120e981c\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"1db406f4a992f006\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"199e4c40d9949967\",\"/knowledge-medium/src/plugins/tables/index.js\":\"069849602f2c5208\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"cf1d51feaa9ae8d2\",\"/knowledge-medium/src/plugins/tables/model.js\":\"dc3bf5c172709d61\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"89fdba83f60315ff\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"f02f6be147f5cf47\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"f2a0b7f99b2d9b9c\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"41ab0f376094ccf5\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"eea218fa1dc7a2af\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"5a4d0e4c9c9cdde8\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"6fb14f3068cf4102\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"c74f78a20a3f6350\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"44c40a2c9b286015\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"8151bddf04bbab85\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"a649c3544842df18\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"6515b959dbe79785\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"8b52203247d19319\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"dee45cb51af37b16\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"da17c93f00b02149\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"4c3653fdbdd05150\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"18e26501665bbd9a\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"82781afa8325e126\",\"/knowledge-medium/src/plugins/todo/index.js\":\"410b8b52af4ca316\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"9abb051f4c0c9bf7\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"15b711df52fefcf5\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"f369ec1f73e55b2a\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a9c87253d4b72e10\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"5526f72a0608ac54\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"27150c1abfc54af5\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"fecc760df9289780\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"899cc07fd771db03\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"887e8e0dee2d6ffd\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"c483bdd2ada27cd6\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"86249e272908ef49\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"52844bf450b62a89\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"99bcf1b87acc556e\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"8bb001309cae8443\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"ced371205a6ccc42\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"7deef96f1645239c\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"43cbfd3f9dba83e1\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"1fdf39a060eb8d05\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"958b7b81493433a5\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"66898c9c665b3c21\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"19168d1c94ea4aaa\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"e7c84682bd650bee\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"f665d22457eb16a3\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"fa23659c58f608f7\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"4ab7c3edfa2059e2\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"a57abee899697a44\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"f2b44ea486093b8d\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"8d2c6b3ee8d06522\",\"/knowledge-medium/src/registerServiceWorker.js\":\"b779060359391e1f\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"028706f2c41ad5f2\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"842a470a574c0cc9\",\"/knowledge-medium/src/services/authStorage.js\":\"5bcddfd38ef3f140\",\"/knowledge-medium/src/services/powersync.js\":\"b4f5beb4cc507b7b\",\"/knowledge-medium/src/services/supabase.js\":\"62fa1a092cf6e77a\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"db28cfd13e78281b\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"28683788661e7d6d\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"14c3c7df4894f93e\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"16fbf3a6c9790ea7\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"04ff18864cbac0d2\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"39a8624c145f46d9\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"c329aec67c6442e2\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"f039dacb6014feb4\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"e3a9357a9fb278b5\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"84935d87c16bbfcf\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"9d36ff05d25ec687\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"23406ae7f36c5eb8\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"aba3ce1c091d06dd\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"4b900748165f491c\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"40d55af0331d5898\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"0772abdc17504838\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"b99868dea3cf827d\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"92ba4cdcf41d0bae\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"3bbc710d6d003d5d\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"527eedd231ab6105\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"b4e6ca512c91f198\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"acdef819da4c4af9\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"8984f0f2d24e1b65\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"2aa55eedac74aae6\",\"/knowledge-medium/src/shortcuts/types.js\":\"4ca5f7edc2812a3c\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"dbab0503f3cfc160\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"05e446287c9fcfa6\",\"/knowledge-medium/src/shortcuts/utils.js\":\"7fe7a2d4658dfaa0\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"c444a5a3cd6e27c1\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"3dbd018258032cbc\",\"/knowledge-medium/src/sync/byteTransform.js\":\"8268343d2046acab\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"46d3c8f1bb6a5293\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"0c1cbe3799e1db42\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"46175158968ca4bf\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"b769164624885def\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"bb3d43064e42e107\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"eb770450328c6deb\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"d1281028f0ceb7b9\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"88d46b63eaac656f\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"0f6eb0cdc6b7cf39\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"70284e557f7d51c7\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"9e74ed9b17694d67\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"849130f52f389657\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"788fd1f5492e7b82\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b31bf6c0346d3ee7\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"8c1ec85de195289d\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"3d02249cf2ca0c03\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"897959f3d8038270\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"9de3dfbc87b6ef05\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"b1444a3215a7040c\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"f7f85f90c7f00a31\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"97bb76c260cd1bf7\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"b51c9fee286f1865\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"74abafc6817d8f68\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"36ea414860d49442\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"71bd5b06ecbfa847\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"f76d1b0abdaa333a\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"0da8ff12ae1147a2\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"85bc61dcf67c6613\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"cc1f40309838a28c\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"5571d965fb0f60c8\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"28bf9b90c1f4c5a1\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"76eb3822190b097b\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"7333996af8e73aba\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"fdea5db5055c1479\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"c9ceafecbcdaa57a\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"fb26bde06dbcc39f\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6a573edec57ff1b1\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"8de1379673551438\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"738975175b229b4b\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"da905370c549ba95\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"a3aa06960eccd4da\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"cdf6677c256d37ec\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"c04d7b43fcf1e77c\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"0784469481df38b3\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"504dac55ba0e941b\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"7ac0b73e269fd042\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"12b0bbc815c8e3c4\",\"/knowledge-medium/src/sync/transform.js\":\"5eba64ac5a7f8594\",\"/knowledge-medium/src/themeBootDefaults.js\":\"0ca21e18ffb0d9af\",\"/knowledge-medium/src/types.js\":\"aa66d2cbecf6b8ce\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"94d996154305e3fd\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"23f09b676854d63b\",\"/knowledge-medium/src/utils/array.js\":\"8151e75d180fcf1d\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"e1c7155e23338228\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"6439c1b04dc9749b\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"80ea0cbd84df251d\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"3e4a9f9db6f4166a\",\"/knowledge-medium/src/utils/callbackSet.js\":\"c46f580d8a983e6f\",\"/knowledge-medium/src/utils/clientId.js\":\"4077165d03f007f6\",\"/knowledge-medium/src/utils/codemirror.js\":\"e48389370aa7d6f0\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"5e8d7d537c54138c\",\"/knowledge-medium/src/utils/copy.js\":\"87c18d3d45e8d194\",\"/knowledge-medium/src/utils/crc32.js\":\"91c7b8e1a80c6ad1\",\"/knowledge-medium/src/utils/dailyPage.js\":\"49907d476c116634\",\"/knowledge-medium/src/utils/dbForensics.js\":\"53793e7bb9ed3fd2\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"1f365ddfcdecb085\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"ca51692e5e57e481\",\"/knowledge-medium/src/utils/dialogs.js\":\"49661fd497f188e4\",\"/knowledge-medium/src/utils/dom.js\":\"34ceffc64d2bd2e1\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"079265c337f122a9\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"48a122b79e1afb09\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"a3273f4b8c6cb401\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"108eb6e8e655a687\",\"/knowledge-medium/src/utils/flipSlide.js\":\"106437c9bf38839f\",\"/knowledge-medium/src/utils/fnv1a.js\":\"a088ffc46302f0d9\",\"/knowledge-medium/src/utils/formatBytes.js\":\"eec3a03d1e12b42c\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"a681ccf51e214869\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"8793b8e64dc16a70\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"d23dbd1e4296d795\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"31a567e3d93f0a5d\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"594979484a0370d3\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"adf9779522392425\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"afa516b023900ec5\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"28955d1a87d19190\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"9d15dbc256771906\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"e43ca5f1eedfa78f\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"a8bdf0992b66c167\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"2039bd0438afe233\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"14d1b2af85576d30\",\"/knowledge-medium/src/utils/markdownParser.js\":\"3264e3786794a521\",\"/knowledge-medium/src/utils/memoize.js\":\"606d5431c9d337f7\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"4d22b835d44916f7\",\"/knowledge-medium/src/utils/nameList.js\":\"1cb66770bb4ef3c5\",\"/knowledge-medium/src/utils/navigation.js\":\"0cccddeb5faed8fc\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"4875aaab6121565f\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"3d7e604238031283\",\"/knowledge-medium/src/utils/panelClearance.js\":\"ebdacb936b2e5536\",\"/knowledge-medium/src/utils/panelHistory.js\":\"b305e5b5ea6f58c0\",\"/knowledge-medium/src/utils/panelLanes.js\":\"ac4f196387ef8615\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"dd8f21d6767fbdd0\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"b35192aa65eaa9b5\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"e4011638e2db5afc\",\"/knowledge-medium/src/utils/platform.js\":\"caa80165ef4f71f9\",\"/knowledge-medium/src/utils/pluralize.js\":\"89a013a90ccdecf2\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"ad15533c26fa4450\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"b948ba1770526355\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"9b45fe2ea671588f\",\"/knowledge-medium/src/utils/react.js\":\"7d853b652307b85e\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"4e593829d5ced18f\",\"/knowledge-medium/src/utils/relativeDate.js\":\"907015fb9966693b\",\"/knowledge-medium/src/utils/relativeTime.js\":\"ae5ffefc11bbcb93\",\"/knowledge-medium/src/utils/renderScope.js\":\"0bae0c8fb81c0c0b\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b9bc1294db6742c3\",\"/knowledge-medium/src/utils/routing.js\":\"39dea99ea61369a4\",\"/knowledge-medium/src/utils/safeMode.js\":\"a1af8851de411753\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"53aafb72aa1adb0b\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"c6c69b5536e98451\",\"/knowledge-medium/src/utils/selection.js\":\"7e311c2ac937f52d\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"fb63f59b2f9e9a50\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"7c627b688cbf29e1\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"24bb8ad48683b569\",\"/knowledge-medium/src/utils/state.js\":\"20de7de26f530e36\",\"/knowledge-medium/src/utils/string.js\":\"09680612083f2364\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"916c38fa8be91612\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"7406c523f26f68ab\",\"/knowledge-medium/src/utils/toast.js\":\"05bb288a91ba0d25\",\"/knowledge-medium/src/utils/toggleStore.js\":\"92ec21a69bc6e629\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"58c594c507576ded\",\"/knowledge-medium/src/utils/userActivity.js\":\"d2a0160ec9fe0f06\",\"/knowledge-medium/src/utils/viewTransition.js\":\"2cef100aebc723c6\",\"/knowledge-medium/src/utils/viewport.js\":\"a8f1aa833e09c609\",\"/knowledge-medium/src/utils/webLock.js\":\"bb746fcefeabaa75\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"2bb00083fc6b31fb\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"6afdcc260970cb15\",\"/knowledge-medium/src/utils/zipArchive.js\":\"b624e5165245064e\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"2b228174576c3519\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"d29b651fa59ed8a9\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"fdb43c3ed0e2b94b\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"8fdf5bb7e97d224c\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"19fd701e284936d7\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"b9ed4fee5e0ed5d3\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"e9ac633a229d5068\",\"/knowledge-medium/src/vendor/react-dom.js\":\"1e695c16d30ac194\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"93c5e3cf1b16ee5c\",\"/knowledge-medium/src/vendor/react.js\":\"ff5cc1ed5f1d710c\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

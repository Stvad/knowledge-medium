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
		buildId: "f9277db7b74c-30376c00",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"f2107cd26f3b6673\",\"/knowledge-medium/index.html\":\"f2107cd26f3b6673\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-Bia8x_Gr.js\":\"ee190cd5e6996c51\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"94a924d1358b0ecf\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-mLLdHwLa.js\":\"f9dec7cc9ff4a303\",\"/knowledge-medium/chunks/FacadeVFS-BmCW3-mT.js\":\"44953f58f3e20ca2\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DMMg6j_l.js\":\"7ccf4d640d909626\",\"/knowledge-medium/chunks/MemoryVFS-t5u5tMpV.js\":\"00ed2a6dacce2126\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CsqUxpTV.js\":\"ffac02015a7dabb8\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-7NtyqnjK.js\":\"0cbce7290483e82c\",\"/knowledge-medium/chunks/Preview-AgwWTjj2.js\":\"51585411a2f21db0\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BOCdr4QQ.js\":\"b258511a71c1983e\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-CdqdvZez.js\":\"c32ca63bf3c44d78\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BEEHcVK3.js\":\"887c5d2bedff20d4\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-_zgj1mYp.js\":\"64c6d9cbf3b94e8e\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B1CcjxKl.js\":\"e522867a65d7b6c0\",\"/knowledge-medium/chunks/react-B4WPTvgA.js\":\"574e0b1936845241\",\"/knowledge-medium/chunks/react-BWCw7_gI.js\":\"1cdfec7be64b799e\",\"/knowledge-medium/chunks/react-CHKCt206.js\":\"ae683000ecce4a58\",\"/knowledge-medium/chunks/react-CIqdcmDZ.js\":\"dfa8f0e346984e5d\",\"/knowledge-medium/chunks/react-Csx3SLTV.js\":\"df0e42c9dd104f7b\",\"/knowledge-medium/chunks/react-JgyWxz61.js\":\"90d060e3b7025ff0\",\"/knowledge-medium/chunks/react-QiN6-ua7.js\":\"114eda4aa4c2a141\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CwM2cIju.js\":\"1f04279872aa2065\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CQ3ZBp7o.js\":\"e5ccadcd072c552c\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BCXkLLVT.js\":\"d92871e6b0c31b90\",\"/knowledge-medium/chunks/server.browser-CZk85uz3.js\":\"2be7d7ada10aa51d\",\"/knowledge-medium/chunks/textarea-BbadsMgg.js\":\"291f623f3b87ebe7\",\"/knowledge-medium/chunks/ui-DaB8AeUr.js\":\"7e5672efa79a8d43\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"301dcf2101139411\",\"/knowledge-medium/src/appUpdate.js\":\"3e59bbf5e548ed63\",\"/knowledge-medium/src/appVersion.js\":\"1bb8bd5e1fddbe63\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"0d347f9018c11a1e\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"7ef61aa87b9e5fe0\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"fb4d60cc88f7cafb\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"9026c11742485eca\",\"/knowledge-medium/src/components/BlockComponent.js\":\"7606c0770f533109\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"b9949570e184bb95\",\"/knowledge-medium/src/components/BlockEditor.js\":\"203d8c0ff63a39fa\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"ae72c2fcb399c73a\",\"/knowledge-medium/src/components/BlockProperties.js\":\"60b49a892ad00340\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"e6456ec2dec108f8\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"9244ec90ccabfecc\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"02f53d7eacf18099\",\"/knowledge-medium/src/components/DividerHandle.js\":\"ac9f25048e864cf3\",\"/knowledge-medium/src/components/DraftEditor.js\":\"d2c49ef08dc538d2\",\"/knowledge-medium/src/components/GutterPill.js\":\"c328e1cad4bb6e4d\",\"/knowledge-medium/src/components/Header.js\":\"8328655bd2977c63\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"115123e936326c75\",\"/knowledge-medium/src/components/Login.js\":\"43cfd4a1475230da\",\"/knowledge-medium/src/components/SourceReview.js\":\"9cdfa3ba6e0a3166\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"b0f10e7898414254\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"9e997e2e581f106a\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"1688ca693a5f2716\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"1363da51c29203cb\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"160a0efe9effa27c\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"2356b26228b9123e\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"bc8b755e6004330a\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"0401103aa583f07e\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"8888e6f1ae893f5f\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"2558a4a9a6ad4a79\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"cdb2b8cc068dc9d2\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"d8b82d7b1ac481f6\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"8d7050c239fab97a\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"d453192fd07bac00\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"f7d08c6c0a7e63ed\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"18089730373709a3\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"eb1830f077b262ca\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"1ed6f14f3d28c439\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"cb731bf75d93abd4\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"1e8e3d5f6e8920cc\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"b31d50ac92e9200f\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"1ec4f717c500115c\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"d6131181f185b9fb\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a87c9d8c034b5c1d\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"e43288860431c23d\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"4b458eaa5a67c4de\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"a725d47f8db337b2\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"b3f0ca9a63cc8d38\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"2f7fd917d76810cb\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"4d515531debe0794\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"13a03f75a0e0c83a\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"877b7e09df04c210\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"f62af4d1488fcd76\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"85f96dd2370f3d8f\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"a56410fc15f2e7b4\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"8fca09dbfb34da80\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"c969929c92dcffc0\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"0ff1d4b63dd4d513\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"a82d3b43d03d75c9\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"f506b5a9dc6d1787\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"ec06a219770dcdb1\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"e3c8a18ac05f5570\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"ff2f8fdbfdba2301\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"cb0caae2d515dec5\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"592a7e8084284744\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"9fbebf0a5cad1f08\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"bce66db8cd147a50\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"f9e08cf1c11faf7e\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"33e619c262a5dc8a\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"4ab3da67e46c4513\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"9485c42ab258cee0\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"dde340da3051bb8b\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"fd625d12aa55b8ec\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"96a41607d56c4da0\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"5ba0f0ba2537da40\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"00c46aedbad99040\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"acf927814037497c\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"ad991c1f8b163976\",\"/knowledge-medium/src/components/ui/button.js\":\"141510ce64a276ee\",\"/knowledge-medium/src/components/ui/card.js\":\"d53f85a24f4b251c\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"05d9f0754ede7529\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"c8e43caafb95b6a7\",\"/knowledge-medium/src/components/ui/command.js\":\"80d71354ce4b7654\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"1ad9193c31ad8848\",\"/knowledge-medium/src/components/ui/dialog.js\":\"08c0a27d1220268c\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"3a0fcc54ff1310c4\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"2f265cfb7be43218\",\"/knowledge-medium/src/components/ui/index.js\":\"7b58fb1ac40cf5ff\",\"/knowledge-medium/src/components/ui/input.js\":\"10e3993f124ac6de\",\"/knowledge-medium/src/components/ui/kbd.js\":\"c7c9c26f9082ac16\",\"/knowledge-medium/src/components/ui/label.js\":\"1cff70ef10c11437\",\"/knowledge-medium/src/components/ui/textarea.js\":\"638e97b28aa3cbc2\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"cfbf016183338e64\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"bfb81c8a7b95810b\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"58835d6673b9d0f0\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"ea025b2753aa07b9\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"17b9c8abaa33882e\",\"/knowledge-medium/src/components/util/error.js\":\"b86053a93bb1b936\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"74dc8b8f23c6ba4f\",\"/knowledge-medium/src/components/util/suspense.js\":\"a3dda26f2a174b80\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"8005a3c0f93653cc\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"66aa71dcf4751d2f\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"02fbebc5bd547c0b\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"563d8cc5daa7d75d\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"627a2c89714ddc6c\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"04d6d5eea6eb29b5\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"89f62a6af4ed79dd\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"e892e8a0da64ccdf\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"3c0557e03d7abdf0\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"d976a3c844301a96\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"44670c3270a462bb\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"e09614238b9d1fbc\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"edc98b3ce4c228bb\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"8a53c4679aa82e7a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"7396486c1cee1e31\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"6ee93e11ecbdf275\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"74b30186037bf30d\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"72bd0cafa2f9edc0\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"9fdf2461bc48caff\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"d47930c4645bf282\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"3b76eedc7a9d248e\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"f46d85c226e3cb8d\",\"/knowledge-medium/src/context/block.js\":\"7631a753e9773f2d\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"ceeafaa3d3d22ab8\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"f9f6b8d17a819620\",\"/knowledge-medium/src/context/repo.js\":\"d03c04ae4ac9bac1\",\"/knowledge-medium/src/data/aliasClaim.js\":\"9d7402ecc1afca6e\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"7099ea7240c71621\",\"/knowledge-medium/src/data/api/blockData.js\":\"6f03c248ea2f7bb7\",\"/knowledge-medium/src/data/api/blockType.js\":\"053354c48b09318d\",\"/knowledge-medium/src/data/api/changeScope.js\":\"2a83dacb2ddf4d3a\",\"/knowledge-medium/src/data/api/codecs.js\":\"0c13d13a68747ec5\",\"/knowledge-medium/src/data/api/derivedData.js\":\"af14885f2db30782\",\"/knowledge-medium/src/data/api/errors.js\":\"cc138492cfcbf941\",\"/knowledge-medium/src/data/api/events.js\":\"cbe90ef662ac4281\",\"/knowledge-medium/src/data/api/handle.js\":\"f5dc02da83222e4d\",\"/knowledge-medium/src/data/api/index.js\":\"63333457c99b1393\",\"/knowledge-medium/src/data/api/mutator.js\":\"886231cf6e36aa43\",\"/knowledge-medium/src/data/api/processor.js\":\"aa538c843f5ab602\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"dfe1c3a3099fdc32\",\"/knowledge-medium/src/data/api/query.js\":\"3767f042f9fa7719\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"368c215e19460060\",\"/knowledge-medium/src/data/api/schema.js\":\"f5dc02da83222e4d\",\"/knowledge-medium/src/data/api/tx.js\":\"f5dc02da83222e4d\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"c59d6dc5b4a46110\",\"/knowledge-medium/src/data/api/user.js\":\"57fc5ef57f46cffe\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"08019e74865f299b\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"4aa7e972d9c13619\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"f9a63e40f71330c3\",\"/knowledge-medium/src/data/block.js\":\"3c441b7049a177e8\",\"/knowledge-medium/src/data/blockCache.js\":\"f2b531b9035744c3\",\"/knowledge-medium/src/data/blockId.js\":\"58c748239c0574bf\",\"/knowledge-medium/src/data/blockLiveness.js\":\"7a92301781dceb7a\",\"/knowledge-medium/src/data/blockMerge.js\":\"f56cd659472490f1\",\"/knowledge-medium/src/data/blockSchema.js\":\"1a2377fa41188a35\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"f1ce44f25e8d5cb2\",\"/knowledge-medium/src/data/blockTypes.js\":\"d3bcb29a002ba845\",\"/knowledge-medium/src/data/childrenView.js\":\"f08be2a047f579fa\",\"/knowledge-medium/src/data/clientContext.js\":\"44751263a81ab126\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"4b47249a77c1caf9\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"6b6d02df30949604\",\"/knowledge-medium/src/data/derivedIds.js\":\"93b5568d367ed51b\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"d262991a44114d69\",\"/knowledge-medium/src/data/facetBridge.js\":\"3ae119976dbe4965\",\"/knowledge-medium/src/data/facets.js\":\"9417a4102219844f\",\"/knowledge-medium/src/data/globalState.js\":\"90838ff2d06ce33f\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"91d796b22d11020e\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"760d16eee198db94\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"8a74d3c2d9b33ed7\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"d5fafc1520aeec98\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"62b0148b70205b44\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"9542d40ae4234825\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"19577313eb4b541a\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"b2e92428a2922920\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"a6a7592b3c289259\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"3e18a1ec66cc1f4d\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"d2e23cbecbded505\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"f6b877a336a781f1\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"491776eec2fd439d\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"36977eb1661704de\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"7d23dcd76d4a879e\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"8995c1693c742214\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"187c1415dbb776bd\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"017b84226b6996ad\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"c19263f3d7b019f2\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"0e11da70f4d51136\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"0aaa0dfe8d2efdbe\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"0e34fb7e9fe03da0\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"38f280127e7f56a6\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"0502fcdf74e0cb67\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"fd840397f0426d0e\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"157d45ef079ec0b2\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"6714d06bcd368dee\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"1566f2cbf67294de\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"f80f3785fc74fc08\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"74eeb05e7e743f4c\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"3ce0dc22dfbd78bc\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"5baa3800b1506f89\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"e20089f18252bf03\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"3f245ddd56a9eed3\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"ae5340f66eaaf627\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"0e0dab425eb3318c\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"830a98276fe98b42\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"2eff3920f05da003\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"8be79499166ddfa8\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"83cc271baf005a3c\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"da49d909542a4cfc\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"622568199021dfa3\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"e36eb1bde3eda161\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"2f94eb878ca264d0\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"510261906b0051c8\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"ac433ada2855aaab\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"6021b64d18871fe7\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"4befbf29656eb140\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"e6acaf7ffc459872\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"3047091fa7fac8d3\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"72253c5933022984\",\"/knowledge-medium/src/data/invalidation.js\":\"1da2a757699c4c74\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"d250c517f268358b\",\"/knowledge-medium/src/data/kernelPage.js\":\"60ae911d95223194\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"9fd48b909dac0dd6\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"b8c0302863eb08d9\",\"/knowledge-medium/src/data/localDbStorage.js\":\"8c2cebf733d847bd\",\"/knowledge-medium/src/data/localDbVfs.js\":\"46f24895cf5336ce\",\"/knowledge-medium/src/data/localSchema.js\":\"973c1d49f8aa31ba\",\"/knowledge-medium/src/data/maintenance.js\":\"fbec3b04984a3d5b\",\"/knowledge-medium/src/data/mergeProperties.js\":\"582a123dc9fb6b61\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"4441852869a65269\",\"/knowledge-medium/src/data/migrationsPage.js\":\"19e2c4de1a7bd152\",\"/knowledge-medium/src/data/mutators.js\":\"36db25d63a9d374f\",\"/knowledge-medium/src/data/orderKey.js\":\"8b87a45ebe154afb\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"9797435360f57c36\",\"/knowledge-medium/src/data/outlineSurface.js\":\"f65abbcf4dc2bfb4\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"22f2b45079ad2782\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"5dcc36f45b3e22ff\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"cc3a417186799722\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"1404d798d1588cfb\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"b503bb48dc9f9465\",\"/knowledge-medium/src/data/properties.js\":\"e6b7e0f6a2812bdf\",\"/knowledge-medium/src/data/propertiesPage.js\":\"f9214425c76359e7\",\"/knowledge-medium/src/data/propertyChildren.js\":\"7058a314d14fbd4e\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"cfda197abbdd3d4e\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"86650ec21c1d59a1\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"91cee46daa5912e8\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"1297bf96a2ff114b\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"5dc9c422787a330a\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"21d5cdfcf09761e5\",\"/knowledge-medium/src/data/propertySeeds.js\":\"8674349e9b66a7f5\",\"/knowledge-medium/src/data/recentsPage.js\":\"8961f9062567ad9c\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"e6e45ef1527bae17\",\"/knowledge-medium/src/data/referenceBlock.js\":\"09d7945d8becb2e2\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"df80f277e4f58fe6\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"8a78497c3a8b1720\",\"/knowledge-medium/src/data/repo.js\":\"24f81165a25a48d2\",\"/knowledge-medium/src/data/repoProvider.js\":\"4400eec277513c1e\",\"/knowledge-medium/src/data/rowProperty.js\":\"d399e36b93ad80c2\",\"/knowledge-medium/src/data/searchFilter.js\":\"025ee35cbecee735\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"311171432429b88d\",\"/knowledge-medium/src/data/stateBlocks.js\":\"7e3c5f29c7ca6379\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"476c2115ea94d700\",\"/knowledge-medium/src/data/structuralInsert.js\":\"4c084175c02f0bf9\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"bbaf2d59044290c1\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"8269090ee1ec198a\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"e40cb7d0b2fd3a21\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"ba5943fb3b9d135d\",\"/knowledge-medium/src/data/targets.js\":\"707a334cb099d89f\",\"/knowledge-medium/src/data/typeColors.js\":\"da49c97f9ed897c3\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"7642f0bd22fb6b73\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"83dbe1f465cd8c72\",\"/knowledge-medium/src/data/typeExtraction.js\":\"089b12cd74d73abf\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"66a6b09af0a70a44\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"609d8efe56d26c7a\",\"/knowledge-medium/src/data/typeSeeds.js\":\"97da5d77a1097c41\",\"/knowledge-medium/src/data/typeTagger.js\":\"b127fd5f3db7423f\",\"/knowledge-medium/src/data/typedRecords.js\":\"e4f58ca9c47d7901\",\"/knowledge-medium/src/data/typesPage.js\":\"cf0eecffa84ac310\",\"/knowledge-medium/src/data/userPrefs.js\":\"cdd68dfe248e3325\",\"/knowledge-medium/src/data/userSchemasService.js\":\"2a03fcf64ed52407\",\"/knowledge-medium/src/data/userTypesService.js\":\"bb0832432999a09c\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"b9aefdf275e4087a\",\"/knowledge-medium/src/data/visibleChildren.js\":\"fa457eb612905029\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"6a103924ee882e6e\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"88988e1361b87333\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"aadb54348eea3bbf\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"9a2e9d92c04e824b\",\"/knowledge-medium/src/data/workspaces.js\":\"26efbc036e9123f6\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"04d00767c660e6ef\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"9c1101aa519bd0c3\",\"/knowledge-medium/src/editor/atTrigger.js\":\"e15a8eb0bcd7a61d\",\"/knowledge-medium/src/editor/autocomplete.js\":\"d6f469b8651480dc\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"f448003b0398ce30\",\"/knowledge-medium/src/editor/contentFlush.js\":\"20a10d39f7f9dd5b\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"21b8896d68731823\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"5364a725636633c5\",\"/knowledge-medium/src/editor/insertImage.js\":\"a7eab29bd988c757\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"ef500b6a73d259e7\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"9e88949cf8f2186e\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"7ef25e156d02e13c\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"7f2a854e446c2dab\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"e5439afb3ffcce70\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"2f04287da9b91abb\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"5b565a9ec7af0b10\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"e835d96681f2c872\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"5d31e63ac7378273\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"6d6374104185a441\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"165a9923d9c73631\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"dfaf7db3c4b950d8\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"79865c2ec91f0efa\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"f5097d4e4939a200\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"55e9252eb7045940\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"0f37bfad51f4300d\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"fcfee5ccbdb1fdf2\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"2876d70511189175\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"34b89c8c6ec18157\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"470f85eebfbbe7a9\",\"/knowledge-medium/src/extensions/core.js\":\"fd04f30122c86c1c\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"09001db406a0ae6e\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"af76781bf7016a48\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"d0ad4428d707c66b\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"13d4e319e0a072e9\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"67a96a010b612864\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"aeb25040ef9397a8\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"ec7f712abb23f49a\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"b9fdc6dd751b7d29\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"95413eb3d8f846d0\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"57d7ca40f8827bf2\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"fd70172bb6888125\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"284d1564e794cb80\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"6531070537c7b454\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"68910923f26700f4\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"3829d124860061fb\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"9d44ecd38d21f2a7\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"cb04d0fe64bc58db\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"d9e276aa488de1c0\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"05682ad3ecbb6dc1\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"2e7e2aa3a5b8a1a2\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"ccf31bbbfb52ec97\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"02c923185a60914a\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"90e888b7e6cb3255\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"667db2735186dbcc\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"d9c24f7a6f4b79a8\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"ad66428e7c30a312\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"ada5ae029753324a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"caf7b6b2911c41e8\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"73922be24a61c521\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"1617e61d2b9a6e8a\",\"/knowledge-medium/src/facets/facet.js\":\"df8754393fa2ac50\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"ae18519154d30949\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"ddf0c835759a6c8b\",\"/knowledge-medium/src/facets/togglable.js\":\"52dd2ace197f990b\",\"/knowledge-medium/src/facets/variantFacet.js\":\"83a8662113379fac\",\"/knowledge-medium/src/facets/verbFacet.js\":\"85517ebc3c11efac\",\"/knowledge-medium/src/hooks/block.js\":\"df1df1072a76a63d\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"c78538223b91738d\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"fd55951883ba5cfb\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"c651d2933ace6017\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"4b50bb57ca0d3aaa\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"9e682813429aea2d\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"17e2ec26effbf65e\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"8f1d646058f464a2\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"12ccb2f3b6af5e1e\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"468eded2dfe2c6b8\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2ea69dc2ac36781a\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"4b78523ade108652\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"bd849e3503eceeae\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"87a22a898e459074\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"839536d8b5f0c80b\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"9da0c10b16ac2e18\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"d2cec4f54c451eba\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"c3cd7be0b19e0e4c\",\"/knowledge-medium/src/lib/utils.js\":\"5cb4513b22e4fe3b\",\"/knowledge-medium/src/main.js\":\"6733a642fa0ebd44\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"5a5b4e012fc526b4\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"026762201a01f67b\",\"/knowledge-medium/src/markdown/context.js\":\"2c2f5f6ca38df290\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"6502ad7cb5a45711\",\"/knowledge-medium/src/markdown/extensions.js\":\"36b277e6c3abb3ca\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"2469c5271b2b479a\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"0e85b2afcd81fec9\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"9ea23b1a5263c2fa\",\"/knowledge-medium/src/minimal-editor.js\":\"77dac9c9a436ae37\",\"/knowledge-medium/src/paste/armedCut.js\":\"ea70637578713ce6\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"073bb6777d79aed0\",\"/knowledge-medium/src/paste/clipboard.js\":\"23bdfbc1d28a1c2a\",\"/knowledge-medium/src/paste/decision.js\":\"75dd8486beffe8f6\",\"/knowledge-medium/src/paste/operations.js\":\"84d79e6709295fa0\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"d8957b3924492862\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"6a4d3f0d8427a3a8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"30552a48f872027c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"c1fec62123e9f316\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"1ebf1c28317571f0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"6b0b8c112956e65d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"112438f628fc5aca\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"8135c70d43d517ad\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"c8c3fa53765e310a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"72d79b73bfa289b8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"755d9d49f6fcceb9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"1962fd982bb55e90\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cc5b90189479eec3\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"196a8c4928ff30cc\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"ef02c2009f58a50b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6232bf2f1d59c8bf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"1a7e34ef7f3518a0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"9d5ad92ba179aeee\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"7dc72cb48da7ea8f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"15e466279c66fb10\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"d2827d4cc381650f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"dc3073a1ff41354d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"d76e3846a934978e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"61dd7af58ee6628f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"07793381a1f152c2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"e47e7f57c1d99a5b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c7945d763f1e9462\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"df440333a799a055\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"e1a95ac16bf4da96\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"b28b45b081793b11\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"caf64bb19a8fc353\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"6e7af25a6a6b799b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"44fed44c10627f16\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"2a2b8a62b2726eb6\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"f9408291f761713a\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"8139e38b5d94566b\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"24ef4e4f76b2331d\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"57f600dc3652b781\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"cdf156e9ca846028\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"4ececa51430253da\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"2d3514512c2f8d54\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"ac93fc7c6bb2d77e\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"a6fb552eea6a27b0\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"f439431cd0336417\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"e45de63e7ddcad7e\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"43b5a596a3caea7b\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"950e711f849bae25\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"9704cce94ce95712\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"72baca01c4aabc2c\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"3d467c86eb20c0c3\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"bec6d5e384763dfb\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"03a500cebfe649fd\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"8420fd5ef61fb421\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"3342841ba00a0aba\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"9dd9c39b398a0424\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"ab3510d253b3e815\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"66a13688216a6b7b\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"c9a65510600ffec5\",\"/knowledge-medium/src/plugins/alias/index.js\":\"4f75a7fdae970704\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"37186a728df4423c\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"3fdce70d59f3d3dc\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"a8e0e25b27856eea\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"0291da42c72064bf\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"7f4266bb2441c2c2\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"4527a6e0c5f02e7c\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"e306260b68f53967\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"54f6c32beb09dd4d\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"f230b6e8ef74ece4\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"9af98e8091e21b8b\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"13c3a8c1be33abda\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"f2ac863fd2061187\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"ab4ed9fd1125928f\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"143802461ba2b1ba\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"2cd84a22566efeba\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"e2bbc31864bbb39f\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"bec9e0f4781b6bdb\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"bd8f6bbcd7b6f655\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"d0b707df3c0dbc5f\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"2966416b297235e6\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"4a58e29da490969c\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"c4d7bae6a99dfeeb\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"75086c9c690f1d9f\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"71476782bdc21709\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"a7b9a1cd17decec4\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"fd00e1dfa4cd38f2\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"c5921ca6fc20e045\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"7a888b53292b247f\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"6de9606d0c1e2c0a\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"dc9d1091a56080b7\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"011848e755120554\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"36555b780bd8b4b3\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"95222ddff8e6ae6b\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"b6c759cf26909b27\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"6a283389845dd9b5\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"24478cfedc910096\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"28ebf8c9b6faf6a7\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"72161b5b5d8f1a84\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"a22ca48cefe96f10\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"449bd3e21c6822ec\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"d66d067fc11711eb\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"af07b7881b792a5c\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"5144e4638377d2cd\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"a3f2ae71c5625b5a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"c0c3a5d50a31c26a\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"b2c085d1a778f175\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"046f1e2065027836\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"d141d6eccc0229c0\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"a0aff41580d40699\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"ec263bf5f1a22d2e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"63c40e1e952737d4\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"8374b522bad884fb\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"63797c7a089f8294\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f09a8bf7e7147e2d\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"c26985074ae428aa\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"e80a15cdc2656458\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"8479e4b2d682fefd\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"c924472d8366f504\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"e101466ca9ce0c37\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"bf2d80d846f2686e\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"44f1bc6381464a92\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"24819d1ad2a7c61d\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"f5faa840316da235\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"626471d1175876e9\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"3cc67c3ca1e52aac\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"68def4a9d90e21c7\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"26c7a9c2219d1e34\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"dcc11f25fca3a72a\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"cd5f52e111149023\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"3003b990615ca83f\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"2e75eb94d8172c37\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"1cfc87d2df5a5b8a\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"01cf8e7c9718f6d0\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0a8f0e4f4b4edfa4\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"221a1351b450a186\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"f87e7e63914f7a2c\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"9bc5d74bca96c519\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"30ab8630e98c7b3d\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"d15d0f1dabdcdf62\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"6d365fc5713785ab\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"13af11877224b61d\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"bfae50c87b7f6b7e\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"ed9f49dd56b16696\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"a873e3d36e470199\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"3d2f28e82720639b\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"b6c8592a4df43a71\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"88db28979f196ab3\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7473376cd97024a1\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"3dc4b2d4581a715c\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"0e7d629b0f4ccc02\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"f3cddcf62f6bf825\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"2bc4e515d81f18aa\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"fe8682e74968bf5c\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"6d9ec1f148febc55\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"ca029df617011338\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"611a67e7071bb923\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"b12a3af75fc821a6\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"a3d41c6f3447e070\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"e155bf81ffb4f91f\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"2d0e9679ecf266f3\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"8b2f7756d8c360a7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"d089bf75bd841379\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"7e7fc82d445d4901\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"6778e46744d71385\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"635b484983d0b04d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"75767ccd09a5a3e1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"bde854c7f092aa41\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"8601bc2025910a7d\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"bd093cbc519bfb85\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"0525fe7e5481e128\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"9c33e02d5e5d3d6b\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"566e288a202bc6b9\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"e3ecb9494928f028\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"f4bb97ca6ca6536c\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"070fc19951cb3c32\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"d096c8cb7364d125\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"50d0f81d44db5244\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"203c6099fba6fbe5\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"b7d61a37e2f64f3e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"b02c070bada6fd3f\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"bdf06902bcc593cc\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"1d0529d9454fb385\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"c6a12f49e2a95544\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"173225dff2ed3686\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"4f757284f39110fb\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"1099ce240a5ab5e4\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"b59a1ac0d496d3a4\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"81888cc44d492b9d\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"ca85f8578dc23aef\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"aa7babd2b5882233\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"30ea100c24f23aa9\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"327749659a8e49bc\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"69a8dc56ce281f31\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"2fc248eed492693b\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"d143ee2c585bb218\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"6a92f676bcaabb99\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"bd36893e93c36814\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"068698388e76a43c\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"cd715fee2f10f795\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"0d8c5860df0859d2\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"0b3721f93ba53589\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5d4a578d778efd00\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"7ac361b7c82c8c00\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"08e52c2ab8cb6f4c\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"36fab1d95a8aafea\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"ff2d891263004b45\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"2825e8dd962c4921\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"1de3c5218c7f82f3\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"ae01ca3e72e78089\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"8364836dcc16d3d8\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"0e99d6b4744c2f9f\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"95b3a712cc303f25\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"45032f2f05fd1592\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"281fa15ca3b6b475\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"c6a91522acce8768\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"ec1793d6c63508ff\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"03c50bf41be5de87\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"73c046d64e971254\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"717cf3a3bee23043\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"ef093ebdae3609f6\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"acfa80b7aaf1f4ee\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"041b9024243a09c1\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"85723c0ebdd383fb\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"87454be485f3d6e8\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"fa72845178cc74f5\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"c21c8e11d09ec3da\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"2890fb8934332525\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"61d983133d502aea\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"38d152c5dbad08d6\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"5aada44e86e595d3\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"68295ed09cac2123\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"7f4184143b46d22f\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"38c00f2441e6a45e\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"47b718b4a659d145\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"1070679041d3281a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"2cd8ab37111d643f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"769e40a083b19974\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"e24e4ba726edec3e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"2fc3897b8c4e861b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"9ee26e7754361486\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"9390db67d643f9c6\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"013d42222c754472\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"1e4794c2aadf569c\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"e6f394fdd97f4642\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"498ae8733c35bec6\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"1ca8319f4ad33ee9\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"a7334460fb15dfbf\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"44c76785a887c019\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"c6fabb43202d6321\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"272f017d72126ec5\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"f77ba4bc7ab574f0\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"91bcbbb84c32f310\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"e2f3a157a7c70925\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"aa1171e219dccb09\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"051a454442b4264b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"f04151805e850ad8\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"1aa1258950f90b3f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"4c2ecf3a02128f63\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"1577525ba582dd7c\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"46da0f11d0ec8b56\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f103a59c0745a1e9\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"7a52bce56fa1cea8\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"9beb03ac7730444b\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"b2e76ec4e28b76ce\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"07cf2fcb87e064bf\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"659d398f3047cdfe\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"08b054a772fa5285\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"bb28c8d480deaaf7\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"06e577fe254005cb\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"55e7260298462815\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"19b5cde03ef34423\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"525fe7de12c6bba0\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a9e1f403a6b044ae\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"9a420bda0ed8d53f\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ffe23739298d82fe\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"087e621c2fae8f30\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"16a31898e7d8192d\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"5f9b2fa2a70d5497\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"d3dd6442492a934f\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"43f5f12538653d09\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"71faf2c1230341f5\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"e92e00a6148b5ac7\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"de30d68e0ce41e15\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"5846e90ceced5d74\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"c9964e37b53bfe9d\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"96f3e87c752c4b06\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"a4fbd61b48ce82df\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"2191b1bc5ab1ccb6\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"2380cf071c24fd00\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"da4c828cb246fffb\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"ad2f3eb1c532a3a0\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"2df343d8884d3e15\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"8a2a1f9b5998c179\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"186b15e53c618af9\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"8ddbe27ac2f89306\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"2978ff69cc1344cd\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"d67bab621ad11c42\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"ab9a2832e591d39b\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"f58f030c629d95a9\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"c3800f9589ecf204\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"6eb5c221acf36965\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"8dd30609c6e638ad\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"ce53fe306b41aedb\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"a5734ddc96838a9a\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"18ecf7e7087aac2a\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"6d629abcc9d6ad19\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"976f512e1db4b863\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"aca023335013a2b6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"1e37e15cea5e5a0b\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"81a042139dab3492\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"fc870fd99e325766\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"6976e01686a6fe8f\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"f62640c4f160fe5b\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"c95ccb8cbbfba80a\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"28ee72e002d63e6f\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"92814e14d61ed080\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"e1d36a2864dce27b\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"5208513cc3a93a1c\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"2c95fde6d3b6b4fb\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"13b5ed1bdb07baf2\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"53357f4f0b892714\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"e884a41cfa4f125c\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"d67d830d53034295\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"9424d8d50ef3536e\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"1bd564c0e1a0040c\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"a3675741e0c420c1\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"f58df4bb495a12a1\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"99932daf6fb92cbe\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"1d19ff797060bec9\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"829f82d9fbec807b\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"275b33b106805af8\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"a7410cb6738d7d27\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"51d3ecde6471c8b2\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"7b0f3edb3cbe7480\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"d494cc6193b5389d\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"64bd1c5e5aa65ce1\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"5817557bd5e21f93\",\"/knowledge-medium/src/plugins/geo/index.js\":\"d2be61d1ba075f67\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"ac7aef2ac7ddd7d8\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"e1b000dc8801953b\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"31b228fb544aa681\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"b084edf0fe1cc405\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"26808dde90aebad8\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"dde18f439977e37c\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"c4660dd8108659de\",\"/knowledge-medium/src/plugins/geo/query.js\":\"4c74e88a6b8bc262\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"90dd5bbecee2abb7\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"a8dcd8860ed47a5a\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"67e0520ff3ba7127\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"6bf52dfb0f13c31f\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"701ec0e7d96d5d7a\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"f30f0387aea2f09f\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"58867acba7b595d2\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"fb0a49c48972fc36\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"1d677c672237b402\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"fc055767ba021cfd\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"dcd58a4dc4096397\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"d703171d11554f02\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"b3b547c25aedbcda\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"401ec7581410a302\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"ca91535c9b0bb0f9\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"32886ee430559871\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"4fc8dce680389118\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"4afa8efa639d5a4f\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"245209df501a8e66\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"8990855406ba2e76\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"56197915a4780b81\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"9fb19ca68258a029\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"65fdc8670c28c4e1\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"fdb72726a8576dd3\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"9075e346ff44a4c0\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"c3940c2a2352efac\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"cc809fccb6f5a30b\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"64176144348bd4eb\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"dada1ca3f2ae7040\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"0bbe51a54a00b192\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"730766744526ad13\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"73f695b30948091d\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"17da8568dc77e08a\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"57595ac6ee75a8a5\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"4749ceb848d4cfdf\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"02d6ccc0093b286e\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"8e8d640938ff246c\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"eb7345327fd3ebf0\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"294360569f6c69c1\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"a4081857199905c3\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"c1bb348fb9ee570c\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"453b723a90bec1e4\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"9ee409efed8a9073\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"f059ec81becac110\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"6003e67baad2df9a\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"2cbc8d1cadebb498\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"7eabc077481fcbca\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"37ae45291d4e77b9\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"436e28d1e320382f\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"3ec963b745ee3601\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"20f3d8fdf8b71439\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"3e96c2b4cf7ee505\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"2d374b3bfb006481\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"6c65b94cd0a27f25\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"8c9bfb9fc198b3f9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"76e8aaedd57e331f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"18c69790e8b7a23a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"4b17682f605d1ad2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"0467bf11cbcf26ff\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ea592d6b18862426\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"e3905309bb24d54a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5563b4af2b80d3fa\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"b4f9505b63f3be49\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"ff3301f67087bf33\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"203ac1f2d073ba77\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"95e91d167ac4516d\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"905241e60b1d0d3f\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"d546dd948c4dcd1c\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"313ce6bf001b53db\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"e8423b95730d5776\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"d10c6949b78eb38a\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"2219f854dc9349bf\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"c704d4d5356febe9\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"054e8d6b09ec457d\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"5360e4fbb5b11f56\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"3e944f9bfc519bca\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"0e63d6dd6fb81ef8\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"90c70228cbce9cf1\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"dbbf5b32ff525132\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"df83b345a9621113\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6d836d15973bbc75\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"f6c77d5e8f5f4c36\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"a1368c12624fcccd\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"82528e1e32bb4653\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"bc2e21b0dd104861\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"add1b8ddcd003027\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"05c3b7898390a4dc\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"489da6a9ec76bc12\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"da838b4c24716ac6\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"5a64cdba4e94bdfd\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"955275a73f1d14eb\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"8da9c424b69fdea8\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"842e550217acc3fc\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"715dfae13b0c4a51\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"aaf9501ddd5d6781\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"db1440fabe9f9612\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"c34f6435feaef55c\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"8527d0a29230c3f3\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"d972da8612204737\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"9da3fc3520511895\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9361e410230dd514\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"c1c709b2f3ab3463\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"2e6a9d8a3c13c955\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"5dfb6e40509037eb\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"8742bc206fba9986\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"51ab3e7528ba4a97\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"962fb2691f17e210\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"731f3e25e420663f\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"dd9c03ba573a681c\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"6f6e9d6f4f0f2f45\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"f8be22912932da43\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"597255e65e3c0cfd\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"8b5cfb0aa1af0d92\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"b59bcd7420d8f225\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"bc22cd5357d9a17d\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"5e1b6b8fcdb8cf73\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"b8ba0563b7e40abb\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"692c0301c57a8e9f\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"72d58558bb43aa38\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"6acc1598e428e3ff\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6bfa53488c895ba9\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"381a3bbcfd0e66a0\",\"/knowledge-medium/src/plugins/recents/index.js\":\"34c52fb60ddee420\",\"/knowledge-medium/src/plugins/recents/target.js\":\"e5f31b0273818847\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"44d542bea482fe36\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"dc7c15b622e7d374\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"5116f26177ed288f\",\"/knowledge-medium/src/plugins/references/index.js\":\"7ad3edf0ea81402b\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"de7a535e83e9aadb\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"bb6777f04d4901af\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"686ca5d3a75e3b59\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"fe9a89ede671a704\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"57372a7333e3776f\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"166c551c42414f36\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"082ba50ae3c71af3\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"cc9493cda27bdc34\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"d492e5155afb13cc\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"0a8f3a9b2743b785\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"c38200fac3dfa4d0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"b64a32db3b634684\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"e6f703a67e99c1d2\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"2147a6f2bc280e49\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"4ade96b88d780b44\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"b779a730ef0a2cd6\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"0c8645e40cb5cab6\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"fe5e022457223521\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"e2be37c4cb879d01\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"d2aa743ef82a689d\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"17f348fef440d41d\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"6dbcd7523dcf3999\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"7654451f25862e5d\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"291ca11afb7896bb\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"a1478bb5a3a02121\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"520a47657a418c2e\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"5ed4161c98f52b5b\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"fa09b7e105dfec8e\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"bbaf544d9e69ab03\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"add806758e31ab00\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"ffeceea46b28ed49\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"910b4154d44966ed\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"fefcd013a69e29f8\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"de2934760d1da32d\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"612b13b640ea3083\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"b6974860ea25061c\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"72ec371dd27a25de\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"a19ddf34dac3e7e0\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"0847ab70ad0d2738\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"8db01f4a972580a3\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"0963d6852c486fc6\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"35c2cfcca83dd453\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"90c6f4720b8dda0a\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"be8db25f7390a9ee\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"7bb8d1fb4c662a36\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"c1c36f2b722afb62\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"86fced23a2175674\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"554affc9b7e30a41\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"d2ac918e65635296\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"672c3b4ccf238831\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"3d748f443680e9ae\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"52e5f8c1e2eafbf1\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"40603344862d300d\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"9c1c18122ede9b22\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"0c3288eecc7b9013\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"852191cc317dbbef\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"18a8d0b62904e4e0\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"b6d469df7b5a4e7b\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"d4f1a4808365a36d\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"23e366b08262b8ee\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"7ac958e6f2036d86\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"6562bdc97c72511f\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"79ba6d1ade9a7ae1\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"f9346bcff6a4bbe9\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"4a512bba66275bcf\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"bf5f776a64edeed5\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"4d5f5137a398cb76\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d9d2c83c16b049b2\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"9e18e47b4ed9d396\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b82991aee0beaad8\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a8c6c1249d71098a\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f982f16dfead1acd\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"8558f5258a397542\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8a82daa13e75fc8d\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"e8e39e34fa61d0ad\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"cec3ec8f1c23fe0a\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"3b07351dbec46f79\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"ba6e3434296d7656\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"1350ad90ac8b056f\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"a1483ab18eda5ae7\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"ff5f65cb42cd3458\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"502360406575c109\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"3fcfd4b48d267716\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"c3c4c12959b09f1c\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"3977dd31cf39e62c\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"cb2437b0ca7b0b2c\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"25b0b1900a21a70b\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"7f214944b71182aa\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"e4ee508848e39a12\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"4ef82e505bdfc9df\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"9117577ea9d049fe\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"baddbc3fbc66dc17\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"ddd1c7d4a4e48fca\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"73e8cb5420675b8a\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"22c27ff3b70fa3dc\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"b2f24c5c9223eba4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"6052afd8ba080f9b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"ac13bef943ea1956\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"edb238b40dfee4ae\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"aff416eb71df3a63\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"8588f71aebafb982\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"2ff20ee645b25009\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"b4b146398fbadf0f\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"97012b727bd46e65\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"9183c327e5219628\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"7c776b1083b486f3\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"b4be1b832e911e4f\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"55869c3b2b64bf38\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"00823ed8e73d7276\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"df9be2a58e3b92bd\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"b6dddb5a41d0fff0\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"4b63fd8f70d234d4\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"bc0a14541dc4179c\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"8944a172841d9ce3\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"75246cde2d82c2bf\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"a65a82829f029eb4\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"8b1131e0d58b6d31\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"aa9811bc161b36ee\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"c28c2870e654d714\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"98632f685da785f7\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"c18c62ee157c15cf\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"bbbe4acc2ddde6ca\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"7660a68cd86be584\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"24cbd3d7e70c8945\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e5c73177ab13cf9d\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"655fcc1b15a63103\",\"/knowledge-medium/src/plugins/tables/model.js\":\"8287107e7b349798\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"5dbdb552526ffeb4\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"308cc12324c840be\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"fe0f2544ea63911f\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"43af74e313e58a01\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"7834c088b51c36fc\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"aab1e416bfb0f7e7\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"bb39c49377447f4b\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"0db072b9c7a1e19b\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"ba3c0071732aa714\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"99eb45492625f1c8\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"c507e93b672ec8a8\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"3c4306defad72b33\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"fbd65d40fd2e9d38\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"6669200b13bcca6d\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"23486e1c680ca1db\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"30b085c8748989a3\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"835f16fa5c016cf7\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"d3461460e3be448d\",\"/knowledge-medium/src/plugins/todo/index.js\":\"2db3e10ccf666816\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"e45e1e5bc45b8cd3\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"016efd2db8e486d0\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"ab8a36de56bab9fb\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"ec997f66707bd72c\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"61092b353807a95f\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"f9b9f3e5ae6526fb\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"d817489c917fb442\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"cb24dfbb9363c609\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"1f88605fadbf24ab\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"c7a3fe998e7367f4\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"f04f8ebf39624839\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"1ff161ea1ae1274c\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"33990423773d05a1\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"ba95df302023ee89\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"82739e178428787b\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"d8306ecfab2ad864\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"3db729ec85a4110e\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"b0c219abd8d9784a\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"5fc0afcb4277b105\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"9fed89fb1e68a87e\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"6c648d04f6e4c481\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"c8f923c104f1457c\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"e6e77cab82231e7b\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"de7ac8c3c69994d0\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"73a8055a7853496d\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"bc66d9ec20b546c5\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"f55c78fdc228e159\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"47f3cf293e7aaff1\",\"/knowledge-medium/src/registerServiceWorker.js\":\"74e9210bb8ee2814\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"ee2a8d2745760067\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"bec6ffd17e53e5d9\",\"/knowledge-medium/src/services/authStorage.js\":\"37f75b9903c3a974\",\"/knowledge-medium/src/services/powersync.js\":\"092a054d03aea886\",\"/knowledge-medium/src/services/supabase.js\":\"2ab4c10f90c330f3\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"8c005531e26f27de\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"60d00077fb02a60d\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"2f2fe426625a3d0d\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"3183e47ba326f68d\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"a81920264cd89b7e\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"d012f5697066452e\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"935529f71a522c84\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"930ba63d67b702ba\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"0d61a8f57559ef98\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"2f08b835a48bc657\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"50d7afd694fc3c4e\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"49a812262a3b4bca\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"58982144bc1e7cca\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"b140dc3645df03a2\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"7ed0ef9c9db48eb7\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"a7afd9079c6cf29a\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"80b5e38ecbd833db\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"dd0c747e75260bc3\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"490326d22a52f38f\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"e26b6412c88142c4\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"f87ba2b33f73ee08\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"dae860432c653d38\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"8a342a66ea80826f\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"fbaff33ea9bb78bd\",\"/knowledge-medium/src/shortcuts/types.js\":\"8e650c0f2a3839f2\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"5fc5136f2e67e333\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"b359c528e1b153fe\",\"/knowledge-medium/src/shortcuts/utils.js\":\"df4200227c0de713\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"177ae6dbcd34ec73\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"1be947c6d9c2fb9d\",\"/knowledge-medium/src/sync/byteTransform.js\":\"bd0d5b1be027cf76\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"e290f8d2d3ae27cd\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"06f2d1255d28fbe8\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"97ce87d53c5bcffe\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"34719e2087ce1875\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"4e4ea2c2af74cfe4\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"295c21b0c435d4e6\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"5c52a9b0bb8ddbf4\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e36aa99358089577\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"4d970b28d61b3f1f\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"a7e470d0bc93a370\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"c78b6bc70cc5990e\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ebe47c46d45c1869\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"cfe2828463d72211\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b15405b849b75c82\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"dabc576c43c723ce\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"a8d27af7959eaf90\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"d6091e175bc769b7\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"ea7350f0cd76b013\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"1af2d74191eb7179\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"c9e29c05878e06df\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"e6096e35cd9c3d91\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"2b424fa2e8bf0a5b\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"7a6971b542febaef\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"b34d0ace56eb6d87\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"24a9e1674836b708\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"9e685be4683e0c1e\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"791b6f9a4465c992\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"576faf0c2536a3a3\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"472a7e198da1c756\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"526826ed7ac11249\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"bc2cca7d6b4fd63f\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"f70334504f73c62e\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"7e8d0226d968a02d\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"23aa0aee87730ddb\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"233dbaa59939ea87\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"d27dbad52a1fe7fa\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7a2d14c51375cd33\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"27f1fec286fd27f0\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"c89e2d32d51a4f18\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e6592ef2d0edc1b1\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"0c7198a84b3c41a7\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"ff29e5bee5326996\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"c33f2ca08940218f\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"d737346669a38824\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"ea9cababbd3b9c2a\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"cdc76322d527617a\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"098da98c1756a12a\",\"/knowledge-medium/src/sync/transform.js\":\"5741d2739d4522df\",\"/knowledge-medium/src/themeBootDefaults.js\":\"9229a27a4ab383de\",\"/knowledge-medium/src/types.js\":\"e6fad327f004ae86\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"f21775d9299426d9\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"e2da6cb85f453608\",\"/knowledge-medium/src/utils/array.js\":\"ed17f4c7b1b2ad0e\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"5154dc13a228448f\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"a5e659433d843fd8\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"94f9c7e07a1ad824\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"5802828de48f3b8a\",\"/knowledge-medium/src/utils/callbackSet.js\":\"9ad02c7634499305\",\"/knowledge-medium/src/utils/clientId.js\":\"bae95cdf541cec11\",\"/knowledge-medium/src/utils/codemirror.js\":\"0b9ec792dd3a636b\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"0e357784d1152733\",\"/knowledge-medium/src/utils/copy.js\":\"9a5b7db28c4656df\",\"/knowledge-medium/src/utils/crc32.js\":\"ba73cc6336be6f43\",\"/knowledge-medium/src/utils/dailyPage.js\":\"e0c16f4947272379\",\"/knowledge-medium/src/utils/dbForensics.js\":\"7bf05de3433169ce\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"26e08ba95a9d1dec\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"7c2a2aaa020737ba\",\"/knowledge-medium/src/utils/dialogs.js\":\"0a93b4edf9c93107\",\"/knowledge-medium/src/utils/dom.js\":\"ad4c8f0caf43db11\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"5165ecf725ba0fa2\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"ae8ab7b6e5e92518\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"6e48f0fef3bf8d07\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"f98bcabb143d0c30\",\"/knowledge-medium/src/utils/flipSlide.js\":\"6447916e7ec8073c\",\"/knowledge-medium/src/utils/fnv1a.js\":\"234d343e6a4b97db\",\"/knowledge-medium/src/utils/formatBytes.js\":\"3d0841531f5a4f60\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"c1b04ca8271322cc\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"58fa306ac679f593\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"98cada7694cc95de\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"bd423af34ec4c9b9\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"46d648a3acf28b83\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"776597a45dc149ec\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"fc303bc1310185d0\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"97cb53dcf4e614a0\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"4aac2dcc99b2fa2b\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"11cf4a44d80f878d\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"6187502f0f51c397\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"70babf1a5e9f8b40\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"0abf3e66da00cbf7\",\"/knowledge-medium/src/utils/markdownParser.js\":\"95c2c8a49af4cd50\",\"/knowledge-medium/src/utils/memoize.js\":\"34ee4d8917d26d87\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"78bf009a0b3a5f86\",\"/knowledge-medium/src/utils/nameList.js\":\"17e569dc567ff631\",\"/knowledge-medium/src/utils/navigation.js\":\"2ecc3df99a4f9cdb\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"f6fbf61d8f0be3c2\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"3f7ef56484e85746\",\"/knowledge-medium/src/utils/panelClearance.js\":\"6b36cf7d8847c892\",\"/knowledge-medium/src/utils/panelHistory.js\":\"6419379b875a923f\",\"/knowledge-medium/src/utils/panelLanes.js\":\"779c595e42d2a9de\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"6c2699175f70f8b3\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"502fdda0b315ffb7\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"c4949face5972faa\",\"/knowledge-medium/src/utils/platform.js\":\"af8b926d7d8a36aa\",\"/knowledge-medium/src/utils/pluralize.js\":\"397967bd0b1b3e84\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"e7fa4de0b0c88d34\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"d49880cb51885d2d\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"4fb181391f7b7aa9\",\"/knowledge-medium/src/utils/react.js\":\"e2298e56c1d23214\",\"/knowledge-medium/src/utils/relativeDate.js\":\"9af478bfd4835524\",\"/knowledge-medium/src/utils/relativeTime.js\":\"f8cef5bcb8aa0173\",\"/knowledge-medium/src/utils/renderScope.js\":\"c2a3ea42f4d10e61\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"5a8c0a6fa1cf6936\",\"/knowledge-medium/src/utils/routing.js\":\"087ba4754d1de8e4\",\"/knowledge-medium/src/utils/safeMode.js\":\"c7535e9031626ee3\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"523beb85c746a0d0\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"c8feb8278757d7c8\",\"/knowledge-medium/src/utils/selection.js\":\"80402e60250906c7\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"9c70970d9612246e\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"54c48905581849ff\",\"/knowledge-medium/src/utils/state.js\":\"f8e987d6700c3706\",\"/knowledge-medium/src/utils/string.js\":\"094ea793ff0bc14a\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"163e502c5babdc5b\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"4377fb8759ec59d1\",\"/knowledge-medium/src/utils/toast.js\":\"b009f51e68f4a491\",\"/knowledge-medium/src/utils/toggleStore.js\":\"04c5ee97f1ed797d\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"b859933d9ff8e7e4\",\"/knowledge-medium/src/utils/userActivity.js\":\"d3483cae0c97355e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"43a89f00c61b71fc\",\"/knowledge-medium/src/utils/viewport.js\":\"3818dd969d21fb7b\",\"/knowledge-medium/src/utils/webLock.js\":\"52bd259e4e8979bd\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"837212b32ee1c693\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"4ed2bc9c3c0c1cf8\",\"/knowledge-medium/src/utils/zipArchive.js\":\"137e2962ee701710\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"7f0d96bd40a9ba11\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"324f11d36c977ecd\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"2feacda693b750f4\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"13b46ac18eac59a7\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"081f454be95502fc\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"608055b7214aaafb\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"0a69734942c7d2d4\",\"/knowledge-medium/src/vendor/react-dom.js\":\"d435c8e315adae63\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"50d7b989e5c0cacb\",\"/knowledge-medium/src/vendor/react.js\":\"ec900bcc2b87965c\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

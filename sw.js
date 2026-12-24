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
		buildId: "21a28aed0974-2ba8560f",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"5f903d9c20393849\",\"/knowledge-medium/index.html\":\"5f903d9c20393849\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DqUk2Vbc.js\":\"90f8c8be3e4d25e6\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"4f5c493481b4c157\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CJV5KCJ2.js\":\"daf28aeaec69b5c2\",\"/knowledge-medium/chunks/FacadeVFS-CtaosfFT.js\":\"8541f8e70658e4e6\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BY6SN4ix.js\":\"f33c53a35e0a5c72\",\"/knowledge-medium/chunks/MemoryVFS-CTWHqSnP.js\":\"8a372d90a4f4e3e1\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CWtw3XkB.js\":\"3e8947b0b3beeeb1\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CSU9PCX4.js\":\"d2ea56a1a4cbef5e\",\"/knowledge-medium/chunks/Preview-D0bGjUIm.js\":\"6b2ba4e7267d858d\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-qCX0nsJT.js\":\"036babfb3490028c\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-yxROhHEs.js\":\"8c669ea731372288\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BH7CtRC4.js\":\"2d05b5346b80613d\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-CFH3tfMw.js\":\"c9c4def6bb54da6b\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BDc-bY_B.js\":\"cb247e8dbab3460b\",\"/knowledge-medium/chunks/react-BDkAKWL7.js\":\"33a5bf6effbb90b6\",\"/knowledge-medium/chunks/react-BKpoZzpq.js\":\"846bb5bd70c94fa8\",\"/knowledge-medium/chunks/react-Bw8eRchr.js\":\"5a0effa4b2e54c6e\",\"/knowledge-medium/chunks/react-C86_rpVz.js\":\"e8bf7b3ed46d0a1b\",\"/knowledge-medium/chunks/react-D4Xewu4L.js\":\"9222c95e4d85e7da\",\"/knowledge-medium/chunks/react-Dh3kjoCD.js\":\"ab4c50c5aa504550\",\"/knowledge-medium/chunks/react-NqRYdPFG.js\":\"a6c45648eff75b8f\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DZWd0MrX.js\":\"43fa3fc3594222cc\",\"/knowledge-medium/chunks/react-dom-server.browser.production-SOWY13XN.js\":\"afc0fba0697f0371\",\"/knowledge-medium/chunks/react-dom-server.edge.production-4VgOgZ1k.js\":\"5248e9ac45ae80ee\",\"/knowledge-medium/chunks/server.browser-H7JRbl3q.js\":\"afdbf06c44761515\",\"/knowledge-medium/chunks/textarea-TFJZiE3K.js\":\"d2ce2e6cfa8055b2\",\"/knowledge-medium/chunks/ui-JrwynkPD.js\":\"850ef7dfd01e5e30\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"52a258c5e86c14b7\",\"/knowledge-medium/src/appUpdate.js\":\"c63b882d53bc0edc\",\"/knowledge-medium/src/appVersion.js\":\"ff40a006b18e7aa3\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"d4d2f6662db1c98d\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"34be3425e1ba553a\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"357fd42a30b56df8\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"585c01f2c99348a0\",\"/knowledge-medium/src/components/BlockComponent.js\":\"8bc16521de910353\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"e46ff3a9ff0611bd\",\"/knowledge-medium/src/components/BlockEditor.js\":\"855b89233e0993d0\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"7f634239e8d17b2e\",\"/knowledge-medium/src/components/BlockProperties.js\":\"84f7c3c1b307a362\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"98074b8ccaf6ea4d\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"8475809a68e524c2\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"65a0c50daaa02a96\",\"/knowledge-medium/src/components/DividerHandle.js\":\"a1ad33b744a452f3\",\"/knowledge-medium/src/components/DraftEditor.js\":\"61163564cee92a9b\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"28a51b2b10a838bd\",\"/knowledge-medium/src/components/GutterPill.js\":\"6550a3c16cc23a17\",\"/knowledge-medium/src/components/Header.js\":\"364d802142be9530\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"2e2a819ab56fe6cd\",\"/knowledge-medium/src/components/Login.js\":\"b3416f8e8c97ed1c\",\"/knowledge-medium/src/components/SourceReview.js\":\"59b15053cf9b3b14\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"ef516f2d9a3ff429\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"1b2f2571c391b0ff\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"0c087113435238b8\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"1f428bac78e6af98\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f6b84c9179820622\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"aecfaadb8c4e43a0\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"56c252ba00bea292\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"d3d926558aac02d9\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"fd5a4c2f906b9a70\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"72366f2208a8a5f8\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"f2aacf68b34f3ca4\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"8c452f90cd01908e\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"2e4e35f2face3168\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"99e939adb8c2ed86\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"a6132e40884dc4c8\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"f968ae41d401fe99\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"48220efb965d9630\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"583d52b6d3d6dbdb\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"b15e1fc39310f1da\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"5c5a2c44a2872827\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"b34b26c886187ee0\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"e5ef5345e5d58db7\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"05247cd29ee2df5b\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"47b071560d703915\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"16f64f7a60304169\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"b1455092b9e09442\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"d17587c05b7260bd\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"c818c2916a2592ba\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"6ea1aab2bfc53b67\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"85d4f09320a41b7e\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"cab265d7fae8fe2e\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"e2fd46b535a31292\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"3ecdc23445e98cbf\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"050c6ed99e9a9e65\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"1f51618295878f9c\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"11cc34e3d4c90df8\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"e0ba7edef57f503d\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"a63c5180d5cc0b75\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"5015392fd993736e\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"483511cd50ece1dd\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"0acd13b21f8954ee\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"2016eb5baf4b4527\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"b0b0ec36fc8bf835\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"82b86dc89657f3fc\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"4ebda2c5f7b36276\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"2fcb91ad42884176\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"685a98c5156e882b\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"ac90e065dfefe139\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"c3f7db33f1952baa\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"f76a51517b728ca1\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"979193d495eb6b47\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"56ffa6a5fc10f0a2\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"96366fc37d954387\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"7f8c8c6b27602724\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"a1722ae546b21be3\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"aff5f3ed723c8489\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"e36726614cb66bcf\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"2919a5596c505ed3\",\"/knowledge-medium/src/components/ui/button.js\":\"beb7ee4cc8d5568f\",\"/knowledge-medium/src/components/ui/card.js\":\"b6b94c9fbf5d84ea\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"e48ca865c76d38a0\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"c4f64fe2c14c662c\",\"/knowledge-medium/src/components/ui/command.js\":\"9719c2462b5a71a0\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"f7ee18457a8cba4a\",\"/knowledge-medium/src/components/ui/dialog.js\":\"1fdcc5555697d291\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"4d6f940a95ae6314\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"9f9001a0c04ba1cc\",\"/knowledge-medium/src/components/ui/index.js\":\"79a6d2df85022585\",\"/knowledge-medium/src/components/ui/input.js\":\"436e50f483066e9c\",\"/knowledge-medium/src/components/ui/kbd.js\":\"dc3c2bfe79afd2f9\",\"/knowledge-medium/src/components/ui/label.js\":\"e57a5e1722b2d548\",\"/knowledge-medium/src/components/ui/textarea.js\":\"fc0c9f322ed65371\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"776623c3815418ad\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"30861f10b9277e3e\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"6638720ae6d597f7\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"edb81332e5366cfa\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"c5d43ecde206d9f8\",\"/knowledge-medium/src/components/util/error.js\":\"0b47e94633412c47\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"f79ef7650b7276bd\",\"/knowledge-medium/src/components/util/suspense.js\":\"d791053e1edc08b7\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"e07b86ea0b12a9ae\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"dd25f30515a807bd\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"5c187f986615fdff\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"c97fed00618b0480\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"c38b57e6e15b35e5\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"2208b0ac9b1c79d2\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"d099bead6ed9571e\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"407552cd3cc655f2\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0678b81c04739f30\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"0928e7646b010222\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"dc79ff1d77e7e2d4\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"550fba3c4a0440fc\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"86716d7f6fbeced9\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"51d49329d7f3c26f\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"3e9ea4def2b3707e\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"6b08b3c0cde04358\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"e0cd1e9900411c12\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"163675fa169bf164\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"27325f163a8a0ab4\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"f00692a4f0ea013e\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"9509eaa7435704a1\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"39bc3d25ae6e4916\",\"/knowledge-medium/src/context/block.js\":\"75756e7141ec6163\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"a051cf46835af770\",\"/knowledge-medium/src/context/panelControls.js\":\"9e1dbb0ccef2c6ce\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"5fe4f4d52c9510d7\",\"/knowledge-medium/src/context/repo.js\":\"0ffb4d3843799c62\",\"/knowledge-medium/src/data/aliasClaim.js\":\"76af28f09a126c2f\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"5d24b76b4e79ee15\",\"/knowledge-medium/src/data/api/blockData.js\":\"975e417f74d57857\",\"/knowledge-medium/src/data/api/blockType.js\":\"6e68c010de55ed1e\",\"/knowledge-medium/src/data/api/changeScope.js\":\"a5126d801ad44a72\",\"/knowledge-medium/src/data/api/codecs.js\":\"babb61dbc732eeb9\",\"/knowledge-medium/src/data/api/derivedData.js\":\"b5df96985a3c6253\",\"/knowledge-medium/src/data/api/errors.js\":\"4b3506342cf84eef\",\"/knowledge-medium/src/data/api/events.js\":\"07b00acd6ebced14\",\"/knowledge-medium/src/data/api/handle.js\":\"c5e015151cf428d2\",\"/knowledge-medium/src/data/api/index.js\":\"4452d92444cedde0\",\"/knowledge-medium/src/data/api/mutator.js\":\"8cd4a7b8fc5bad4b\",\"/knowledge-medium/src/data/api/processor.js\":\"ffc3bdcc3512b8c9\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"9f0f33cf19fd5802\",\"/knowledge-medium/src/data/api/query.js\":\"2cb0cc602994f85c\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"8a3f0f3caafe9a6f\",\"/knowledge-medium/src/data/api/schema.js\":\"c5e015151cf428d2\",\"/knowledge-medium/src/data/api/tx.js\":\"c5e015151cf428d2\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"0043333fcf780333\",\"/knowledge-medium/src/data/api/user.js\":\"0165045cedd851aa\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"17628c09a6ff0800\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"929a391bfb187ce8\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"ffc72675b9ac5f22\",\"/knowledge-medium/src/data/block.js\":\"2cac4dee484348d0\",\"/knowledge-medium/src/data/blockCache.js\":\"b64bda23f2ca1a02\",\"/knowledge-medium/src/data/blockId.js\":\"f186fe623124bd20\",\"/knowledge-medium/src/data/blockLiveness.js\":\"22782e3eca41a70b\",\"/knowledge-medium/src/data/blockMerge.js\":\"dc53df10d42861c4\",\"/knowledge-medium/src/data/blockSchema.js\":\"cb2a3fcd4b484f65\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0fb5c88a2ce62aeb\",\"/knowledge-medium/src/data/blockTypes.js\":\"07e939477b04324b\",\"/knowledge-medium/src/data/childrenView.js\":\"ece62aa176036230\",\"/knowledge-medium/src/data/clientContext.js\":\"add5cb0d61cdd583\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"562ae3b15ae3a81c\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"eb9a616430ba2e1e\",\"/knowledge-medium/src/data/derivedIds.js\":\"cd72d33aee5b7a88\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"4f755eefc9d9ee51\",\"/knowledge-medium/src/data/facetBridge.js\":\"6429f644f6211c16\",\"/knowledge-medium/src/data/facets.js\":\"57c4e81a97f24095\",\"/knowledge-medium/src/data/globalState.js\":\"c835ba84d890e2bb\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"9cc32b2f20da10ab\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"9609f927a74236b3\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"a71ff757d1f073fd\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"eec186b7dd2ab203\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"aca4bd891115acf5\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"89c4defab0e6e0ac\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"2a0e6c66ab9c0428\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"719a25e014a13fef\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"f90a4e2425a190b6\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"e3a69a9b8ac91e06\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"413af4b3d9436252\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"f117a7ad93b5df16\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"2b77962b639f1471\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"bc553e3cf7e71986\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"edfa54e69cfca6dd\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"5ccd1163a1ec919f\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"1b6581ff2df6a56f\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"00675287853c6d3d\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"cea660f19cf5111c\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"750d1ac6d08b8234\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"238ec9c23f24c993\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"a6bc6f778417daee\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"6708160e3bdea08f\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"23013f56dea58a93\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"bbec16c3c5b451c2\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"6c300961d4935fbe\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"b466ba1c42f8e184\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"1f17e7d72b28c13f\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"9312470451f2137e\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"ed468c9c849b9520\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"cd86e035a558da5c\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"7a604ae1a720f831\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"ade9b632db92dc0b\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"bd44faa3deb0012c\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"7216b1ccf48369cf\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"214f50bc8c1e8e5c\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"52bc54b4268fa17c\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"8f7dcbbe0870b017\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"8b1daa4bac261f2c\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"db1288c73cebda9c\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"86762cfbc158eb1b\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"db958eb8cfe000bf\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"165623791cb548a8\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"d8070083e74fb23a\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"a06394db2bf413ed\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"9574399a0ce3f468\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"c49034b087e6f92c\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"d21897d07e09768c\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"2086b056456cb1c4\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"71959229f513cb96\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"d61d7d42618b50fb\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"fec013e346c4c64f\",\"/knowledge-medium/src/data/invalidation.js\":\"69ce3f631a732ae2\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"cddaf50fcfa9a35c\",\"/knowledge-medium/src/data/kernelPage.js\":\"defe55af745ca62e\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"9627fdc33a74e39b\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"314ab450f658aee3\",\"/knowledge-medium/src/data/localDbStorage.js\":\"d06700c7f5201186\",\"/knowledge-medium/src/data/localDbVfs.js\":\"5b0b4ab3fa90932e\",\"/knowledge-medium/src/data/localSchema.js\":\"91527ecd8092fc10\",\"/knowledge-medium/src/data/maintenance.js\":\"9cd21c106cc5040b\",\"/knowledge-medium/src/data/mergeProperties.js\":\"72155736da086e9e\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"78c8e4357a49f1a0\",\"/knowledge-medium/src/data/migrationsPage.js\":\"09880b51f4cd0697\",\"/knowledge-medium/src/data/mutators.js\":\"a29b13b2cfdb46ac\",\"/knowledge-medium/src/data/openEditorState.js\":\"0af69e8431d719ca\",\"/knowledge-medium/src/data/orderKey.js\":\"5ec9f21a8d860782\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"735e354b311b44bd\",\"/knowledge-medium/src/data/outlineSurface.js\":\"39e93727803067ed\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"bcffd3372dee2cb3\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"a76f09eb5258daa7\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"737ab4d33b531d7b\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"ccaa981204a6c8b9\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"f6956e948b6644cc\",\"/knowledge-medium/src/data/properties.js\":\"f251440d5bf04330\",\"/knowledge-medium/src/data/propertiesPage.js\":\"6b86e19279d67a6e\",\"/knowledge-medium/src/data/propertyChildren.js\":\"ab684e2ef41e3fcc\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"0cea65d96b5ec1eb\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"89bc70ca66c41744\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"6de9f46515a9e30c\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"0e3fbc8e6ec86424\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"bd03780f46ae3f46\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"771b784307cd509a\",\"/knowledge-medium/src/data/propertySeeds.js\":\"fe82644f5e6f41aa\",\"/knowledge-medium/src/data/recentsPage.js\":\"7e0f4af1dda866c7\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"bccdee760eb44fe7\",\"/knowledge-medium/src/data/referenceBlock.js\":\"dd269415ebbeae38\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"73e25deaa7db8700\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"7844f0c426479684\",\"/knowledge-medium/src/data/repo.js\":\"94acd65963315fd2\",\"/knowledge-medium/src/data/repoProvider.js\":\"714002e1a3313a17\",\"/knowledge-medium/src/data/rowProperty.js\":\"b297a44ea55b9c16\",\"/knowledge-medium/src/data/searchFilter.js\":\"0af31889da6b39bf\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"0039e2f3f9d3fa0d\",\"/knowledge-medium/src/data/stateBlocks.js\":\"8f1e970ebc757384\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"2e37f7bd50917726\",\"/knowledge-medium/src/data/structuralInsert.js\":\"8856eb1afc6ae82f\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"13ee58f2b2b81953\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"5db2dd231e3d6dcc\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"ccc84f7b148c3190\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"b905b16cb07f669f\",\"/knowledge-medium/src/data/targets.js\":\"068d3f60e4b93ca9\",\"/knowledge-medium/src/data/typeColors.js\":\"47bdb9cc902e75df\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"6d99217db936ee30\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"8519c174f7734089\",\"/knowledge-medium/src/data/typeExtraction.js\":\"99dd603a2a629771\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"aeccfae0e38710ca\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"41fba9dd5d8d0a27\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b2b53be294e92380\",\"/knowledge-medium/src/data/typeTagger.js\":\"5319aa4897f57b76\",\"/knowledge-medium/src/data/typedRecords.js\":\"a426502b83a2d6e7\",\"/knowledge-medium/src/data/typesPage.js\":\"02cf1931a6b361f2\",\"/knowledge-medium/src/data/userPrefs.js\":\"6e081bc782e1fe9d\",\"/knowledge-medium/src/data/userSchemasService.js\":\"d114786f725441e3\",\"/knowledge-medium/src/data/userTypesService.js\":\"ded55bdea7f4fc8a\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"7fa260bbbb33faa4\",\"/knowledge-medium/src/data/visibleChildren.js\":\"5cbbd5483641f605\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"b85476d2c7b4052e\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"9fd8a7187560d962\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"dab50df8158eb213\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"079e1994245f62a5\",\"/knowledge-medium/src/data/workspaces.js\":\"d3ab0d5c1c7e2ea6\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"eea5dbde595d4178\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"13e0dc3b553b49d6\",\"/knowledge-medium/src/editor/atTrigger.js\":\"3a2373552f751707\",\"/knowledge-medium/src/editor/autocomplete.js\":\"3ce0fb4804e92f96\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"927af1b05e01cd0d\",\"/knowledge-medium/src/editor/contentFlush.js\":\"05a5a28d8245784d\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"744b2784aeb7ae5c\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"6a779d62d73a0d5d\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"ca83bfae765d771d\",\"/knowledge-medium/src/editor/insertImage.js\":\"d71d70f7f21c6306\",\"/knowledge-medium/src/editor/openReference.js\":\"1b1bc12b2ce45d92\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"c09dcf1b65c23973\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"883138d9938c4793\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"9b61ce9e8cf358e0\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"5de4a307b7789b85\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"05728273a92e7655\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"7bc4af64bdacb622\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"e03976b30a07b56b\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"726b60c27c9a16e8\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"efda564d5b886c6b\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"61c3d7f4d28179f9\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"3dc44c960434dc9a\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"55e564d92ae110c7\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"abab432605813861\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"277748e0e41854af\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"20d1924bf38e98b2\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"41ae3d21359581ca\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"dfe4f1c9ebe45a37\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"35f6ac598fc43939\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"cfb3b3a370b386ce\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"3e8637ecf76b8d4e\",\"/knowledge-medium/src/extensions/core.js\":\"89bc6ed7a7e97a07\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"5d8b1182e52ddfd5\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"d70db944e970f6ed\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"221080da16da8d5b\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"3b694929c8cd5949\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"6ea4e156538e28ef\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"c70e5d02688a5caa\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"833eca27441a58a4\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"b9cb9917d74336ce\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"51e8fc4a38334812\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"fe9c97ff44e1c5c6\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"a6e404ea915db790\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"5e3742c0a1854ad6\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"84fac947a5724d30\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"10b371b754ec62cb\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"910a8074c6803e56\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"431a5a852f2c575d\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"a69cb94bee374a3f\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"9340dbee06a61212\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"3f0f5d1abed032fd\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"904ed1f29e365507\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"995140666e25480c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"dce6fc86b4e02ac6\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"c2795a19596e4e42\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"82ea0bc8dae3c71a\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"173149e4c9b9c42f\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"0188b05ee56e74cc\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"17271205bc5137da\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"74c575adaff47879\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"49306cf68e3a406d\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"5a121ea452530f78\",\"/knowledge-medium/src/facets/facet.js\":\"a118c1446e513e21\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"9ece686d9e440d45\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"b96ddc96cbb93a10\",\"/knowledge-medium/src/facets/togglable.js\":\"bd2de05371fd9253\",\"/knowledge-medium/src/facets/variantFacet.js\":\"70dcef1d3402ccca\",\"/knowledge-medium/src/facets/verbFacet.js\":\"14d65405be793861\",\"/knowledge-medium/src/hooks/block.js\":\"87fd6ecc76b892a7\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"7398b02770dca2cb\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"6f881b25d1800823\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"0bb3f888d7083d82\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"01d6371d49fae80b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"df62cd9c5c77e211\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"fd25d8af94b55f6c\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"9459c67c950ff52f\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"3d95511ac7b7f704\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"4c3a2b08fc1c30ca\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"3c48221e26a57388\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"d2ca2c98d94ecd8d\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"f52947e6bbfb7595\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"d81ab37370f4f5c7\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"b59f29fd63957ced\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"ef50b6cd8c8d8e39\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"4fb9b42ca6409800\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"5da8cf9d11a404bd\",\"/knowledge-medium/src/lib/utils.js\":\"eb038f722e98581e\",\"/knowledge-medium/src/main.js\":\"3e58493dce716e9b\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"847bf965a4fb4975\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"c69a5c569779ae2a\",\"/knowledge-medium/src/markdown/context.js\":\"c8c0111116f26c6c\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"ad0289d093902322\",\"/knowledge-medium/src/markdown/extensions.js\":\"d7bd50b3de7788c5\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"f383454b24fc459d\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"20cf889037e88a72\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"f05405e32c8eb807\",\"/knowledge-medium/src/minimal-editor.js\":\"62bfb54250cea7fa\",\"/knowledge-medium/src/paste/armedCut.js\":\"c6f767a9de7e09f2\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"592c994f5b12a4e3\",\"/knowledge-medium/src/paste/clipboard.js\":\"3f5c5bcc47e65baf\",\"/knowledge-medium/src/paste/decision.js\":\"d4ba0c25d98337fe\",\"/knowledge-medium/src/paste/operations.js\":\"ef648ec1c39b019f\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"391cdcd9e10530d2\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"c13bcb3d69854686\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"9661ec62f24d2d83\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"07356889d45a57eb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"a982bbf962120168\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"a780c9db86cd1e5f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"eec719bc4c25a2a6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"1f4ac425ebdb0fad\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"6e7004ef519e0303\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"b3f6801746ab9a24\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"8436c02f018658f1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"ea717b02beef84b3\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"582b09fd1d8c360a\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ff6536a2e631da9b\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"464da5766f7db4b4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"6125c4bc4a26f0b3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"6a84d3b34df83159\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"9abb853c83042964\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"bf8fc0b0f9310349\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"1df89be513f9551b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"2df5afd8cb388d96\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"0f9802c76796192b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"675423ccd52e1072\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3c044b037dbf8157\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"3ca5871cb8354137\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"6ba5c5d155382cf3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c65777c09452dee5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"f9e643766be28608\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"0e53012e99adf7d6\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"d2571261cd60667d\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"c5601ee3f7234025\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"fb50d86b4145c930\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"6cdfff08a7c5f903\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"deb02a299274e839\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"6c505fd5c25f2076\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"88f62021091e4cb4\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"30057504e1a18a8a\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"7ed4cf018e7d7f65\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"cff83d7778e0ffa3\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"066ea81ede58ace4\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"b540afa065c22964\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"67f847c88b5afc74\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"60ea116585983566\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"49b3f5ee6e2c67c0\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"dde35914e4d6ce2b\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f91d1efb09018ed8\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"4c0b16ddaceeceb9\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"a325ca295e66f2ff\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"f06f4eb0a95de4ea\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"70a39533549177d5\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"6924b104d263dbd2\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"cf42d7806cf08934\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"8c88a64a8472f728\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"cc8944d65e3613a2\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"16bac53f671f61b2\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"b78c1156bf0a4640\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"ed782e508ca3f6ee\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"205d64b5eb1ff5ef\",\"/knowledge-medium/src/plugins/alias/index.js\":\"769c960afd303fc7\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"8759e7912834a97d\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"047944199ff20e7a\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"51272d495077f5d3\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"440befe5bdb4f7c4\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"a2352fa043b11daa\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"915335b3b4313486\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"45708d5c8d1b7250\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"f72548846ee60f15\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"32ce9ee50d65e1af\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"4f4097ac3f1354f2\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"f5c9beded26413d6\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"9629b465dc540892\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"656a3040ee87de8f\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"de9974020ac4b55b\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"7e0100c2ce7d29e8\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"175dd696151cdeb9\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"6c5dfd50b2fc6e52\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"fd0636adff2cf5ae\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"821c48e5a1ce3db7\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"e5e1eee3fe53ac5b\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"1fbcecbeeaa7395e\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"0d0aab89d0f90244\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"6c669d68601db5b8\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"32633d341fa1473c\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"8596848c037772cd\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"15f75108a4da40d0\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"f0f2fd2b428d4a1f\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"589362cb727dd1aa\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"e6bd3e85f4ddc582\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"f32eb651d61aa2a7\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"2d14464d5831a3f6\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"d4744a6cf23d157d\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"1c61c21f462cc730\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"d964fc76b8b78b15\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"bcbcc412b28a1503\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"0363a3b666d9df11\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"4ea68c5bdbd18ead\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"0a71b853e3b129c2\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"6fcb6714c3ab3873\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"706c9f1afa2176b9\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"bfeed6d2becabc48\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"57bba07c982928c5\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"8a2ddcd7438bc2ba\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"b087c38332447eb2\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"3695686197f01d42\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"ec2b466b97b469cd\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"30982fb813a52cd9\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"0dc083d8f73ec836\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"b9eedcd6b5547c9d\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"f3e551e0cfd28ed3\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"866880b940058cba\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"bfc0843e7668d070\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"01f2e258658c18a3\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"fc7ce273476b0b51\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d96c4c1da2dc69c0\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"43dc0f39ba313bdc\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"5122804ab2ee8457\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"6c202ccea77d96cd\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"c48687ef41706777\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"fccfacb4944a3734\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8d1ae2550b78b9af\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"fa40434df3eaa1fa\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"3c10c3e2c875503c\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"59ff82b4819ae338\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"375ada3b02c9009a\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"b6060cb09dddd0df\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"5ae9c11afd06fa53\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"d37f0b3bdd595034\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"2de52475ace7b35b\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"63deeccc4043f178\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"48003062429825b0\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"67cc823b4bede3ad\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"ca62c0bf1a08a27e\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"973ade250c9a8746\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"05a610fa1aca0e3d\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"487df0fb64c888b5\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"75369be40658d088\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"21b4be32ae2dd634\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"c27ad9334081faf2\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"0c1d89b1bf6f256c\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"54d598f2b0705d67\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"3b981957d8da5af1\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"e3c7a1bbb8639b7f\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"79ab42ef925292e8\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"13a297c0a213217a\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"839032483d24dbc1\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"8fff37528bff24a4\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"6e67783afaf71689\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f6572d8c59dfbe91\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"6932d8a9153773cb\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"b5372046b8258dbf\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"62a677d28adeddda\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"333033d7b6f8e2a4\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"c504d54e938649a7\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"29b9217f7c5f132f\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"3388dd66ecd94593\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8a3e0fdfc0e626b1\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"b5a07c79de20c01c\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"f8f8d4303d351b1c\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"b9607d63d10af541\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"034698aa32ca2876\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"f98c17663ba3f597\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"eadf3f6e450b2938\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"fabc1c6842033a24\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"c7c1754d8355ebf2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"643cd24c3dc87a18\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"51df1392a7cbc2d7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ebbdd6c37e2a6570\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"f32a0a16197dee99\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"e07228be7157f994\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"36635f476aa8bcfe\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"f43e425889d1b769\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"a709951f52d5e428\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"06715013f05b423f\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"e7e29cc062a8e7a7\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"c26473e182a60eb1\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"900c920fd6baa25a\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"eb149815ba50f52c\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"811722e2d1d19003\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"2fa39f500252daf2\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"2f7bea8de21d1a6f\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"440d512807b9faa9\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"8bea1d3088477f0a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ae4733fb62f211b2\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"e3864ccc63071fc8\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"84dabfe9ee58b3cd\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"7efee45e5c9f8c5a\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"688e92932e2599e4\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"934779a8558490a2\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"eec64b7bd251dd9d\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"98357eff82b439e4\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"108ae882335578e5\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"608a2adf600c8080\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"6426de8b3068cd76\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"0844135923f32ffb\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"9b69a511daa500a0\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"84c1a74623889955\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"255a757d599d2a76\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"dd86165a0ad8cbdc\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"1da5776f620e3ac1\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"a574b1883a1fa9bf\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"dbdaec532e419dc1\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"9f31e2e87d5e9210\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"1d53fbce773e062a\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"eed6ce04538f2ed9\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"689d6f86c8568b91\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"ae3ccc27d490f9b6\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"74cb6ac7e6b4ead7\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"2c0904c273089320\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"f9278986cee7319f\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"c633997c1e222cfc\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"75a4635a9bede51d\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"fc696fc7fe60e041\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"fd4e6781f00d2271\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"f8f088b26437485e\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"4f88c3b22f3002fc\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"0711561812835fab\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"ef30ba452f597052\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"7fc86792e5fb968d\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"15ea4336c0b3db07\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"c8b907ca08af08ce\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"7e76d9637527d714\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"fa5a4ebef0dec692\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"f04c19ed35f46f8e\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"88e6743546e6e81a\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"96c5a9108dfa3d9d\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"1d3a4b237a4976f7\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"30360e40fd13528b\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"dcb352578ba5a328\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"e8a9ba61ceafa0c8\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"99de397a4cd7d72a\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"38e5268d51d134a9\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"9326f1c3f47ab5c8\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"9489b49bd17c6fee\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"e35ca1b08cce5f62\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"1a126a4ab8261af1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"41f4ea6c143710e6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"f38d981e462b6c1a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"6fc0174462759815\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"59fc066d34652f5f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"fe0e74800f020479\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"2947911d232ac497\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"ae5a069b798e96dd\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"614561563be67099\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"c119379db03d9e44\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"9c91a961a289e460\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"a2d851dda1c66d74\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0ea8071531e4484c\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"da20209abc0f8e7a\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"a670a496114dacda\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"f3190a92413a27ab\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"460f9b70ceecc5b6\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"60c53cf0597febe8\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"0cfa4aefcbf902b2\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"2837aff454ee1e1c\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"782757bd2b5a37d2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"9ddbcbd64d9f6dc9\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"8c170ebe13be163e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"123ea1e6d4ce4ebe\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"efb7878f2cd47661\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"fab5b9e5ecf40266\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"6c0a3a6c4d102e32\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"b65701ff5ea34c11\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"c461d6945f2ae9a7\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"e56f590b79381f8a\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"fb40d55d84a65e99\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"88670cf13ad3d249\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"ce3647b7072efaf2\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"5d5b2b1adb9ba0ed\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"91105af91af3d3cd\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"ac00d4a160db5260\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"962e227e538977e6\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"dde7c5531503446e\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"857dcab96ab52a80\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"8125a880b7df35a3\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"de3e89167a67bcfa\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5eb68bdb323f1755\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"28a50aeeac31f391\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"5043ac57813cee24\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"f4e82de67992dd0d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"e4f2ad358413730d\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"6b18ee84123984bb\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"e96f55dc76611897\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"cc9db81c9a68978d\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"02e52f51504e9686\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"f6ba88b31997303b\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"a1e19216f1f6a519\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"b1c91a48edc12ecc\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"d100d4d0a56daa19\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"6474c4a90cf1b158\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"8c7464fcae233974\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"9bee6a81ad54c7cb\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"9bd893001d556520\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"ffdd228b47805580\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"77430f3727f27d03\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"1607cc583b86900a\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"e2f02b609629b0d9\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"02904648ff4be8de\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"f5d156661bf8e482\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"2f8276728f6e14e2\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"5eb28248c2677862\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"5881feb85f43ff3a\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"cfe56946a3a1834b\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"c9385699f3e1a1dc\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"2ad3f249f1ad85e8\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"90c05e7bf3809609\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"f2cadd7a06876fec\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"09dc7783143a0390\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"4b21eddb6b0d972c\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"90aaefca59d7d84b\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"3939c9926886df4a\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"915d5aa976ecf84f\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"bf088dfb90d58130\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"02f21cb28c7a997f\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"3014c0e0325c7a28\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"7990d55f236d2470\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"b85b1b8bead4bdab\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"7ff90c9f0cf7dcb1\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"4cfec51c5d5d0b33\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a4137a404c54023c\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"253f52ac4202de55\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"a99c6fa8474b36e1\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"28f652888365259c\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"1458b7dcfb445073\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"a74ecae98f272536\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"479b5880eadf9a28\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"f98af629bb3f81da\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"5ae48f780745eba6\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"9aa6716b75e4e5e1\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"eb8d879918b55507\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"a55edafbcd79d903\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"13d7565db5e3c617\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"e4ccd0f23dd7f556\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"fef425add6449dac\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"a4e4ffe488683fd5\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"08999126324ae483\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"ea6268f486813c11\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"c778947784e4d08f\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"ded200af71b0a1f2\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"fc5f90347b2a86fe\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"70827f958f0294b9\",\"/knowledge-medium/src/plugins/geo/index.js\":\"daa0a883bd56991b\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"ae61cdb6807764eb\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"97e75b24c3c90aac\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"bcb0ea8e2fe78659\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"ae5425a10bf6447f\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"2c5c796ebfe38760\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"8e496a40dc21f53c\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"45fec7a2dfd872cd\",\"/knowledge-medium/src/plugins/geo/query.js\":\"e6af7f404e1f1a05\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"5640ba51b1404033\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"b39af410a2bcddc2\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"ded9bebf9ae504bf\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"412e139f502c5ba3\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"84e5ec434b6a692e\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"22c9f4b7a9c9f972\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"e02369fd0cbd004d\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"f77ae9158039ea3b\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"41068a96b9a2cfc6\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"62086316b005e385\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"985e8f2a8ba219bd\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"50ea44106c2e8265\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"f1d8d79aaf32637e\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"e7c21b5663e4a4ce\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"629469f998cf3a48\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"b9eba30cd5fc31da\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"de4f99217b31d6ba\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"f296cc01891d51e8\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"1151c920d11934ef\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"443a3437a0f41877\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"a5f88803ae4d4456\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"cbb9b4a873e219a2\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"bba9237ed771b692\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"13eb785b5d1e4e50\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"8aed21592a22ae31\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"57782c60c67acac7\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"ca7b1314818d74bc\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"587c31297c540db6\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"cce32a2dd6f49454\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"a20ba04619f22956\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"c636365ff1a50268\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"cdb7b5719d6af75a\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"ba6517a37f95a5b0\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"110946609ba07942\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"68b74d816f5882e6\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"1ad9c8fd3fb0eaef\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"471c9e4af18348f1\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"f9a6104910af21bd\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"5bea28f5ef52c1f0\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"307338c2a914e070\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"283d7405f1ee5fdb\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"41f0fb1b54c0e091\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"1e1f3cf6ed755db4\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"954f1f7cac8f0bf9\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"062afbb2e0132bb8\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"fdbaa8910d87db76\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"171aa4bc0888aff4\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"ee58e6005bf9d4bc\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"743d903817b51955\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"d010bdefeaf52d2e\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"f1a2c8a258ed0763\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"5f2ecf12e11dfbdf\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"74cce2b30b9c1e8b\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"ef56ac115ee2e768\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"0f351709d9dacca8\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"fb678949a0418bd8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"d96db26f72ccd60d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"946922ab1966b7e8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"a893226c1faf00a3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"12d83fee0473c891\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"4fd59c16a57373e8\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"c97e75694f5e498e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"ccbd95d763b0ada9\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"721fc2f8feb105d3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"1451bc2e8c4698a7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"f84ea511e858069e\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"dac6a2fccbbf862a\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"a8afb7e6a9961ca8\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"d7e6d1cbc32c8267\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"44263301c471760f\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"47f88f84ddcd8cfd\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"5abdb5d760789eeb\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"621e5178d93f5ee5\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"b0d8b1ebcb7a45fe\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"12848f94d87a496e\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"b4ed1ebab8d341a9\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"7b91030592e94dd8\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"704e2e4a614416a3\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"cac28941c87a2732\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"bcbb3b74f9bf3a07\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"96baf62e0721bc0c\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"326ad5c086b46d8d\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"bc3648eb2018fe6e\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"fea4fc5a6d572d72\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"2397713861a7b443\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"da6a55e0c1c32658\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"38cc74bd5bafa8a3\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"891b3ee4df2d13d7\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"6da1da79d9621aef\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"36837e0ad1bf6b08\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"1d9f7349cd23fed6\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"d54ddd3153f33d5e\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"2223c6e1523d6443\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"e420c0247d303f95\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"94d665bdb328b8b6\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"efd6a2f23607e1a5\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"43df9844eb3e4174\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"a1f27b36090f96ee\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"1d83bf346c71b6b0\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"1533bf202cf52349\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"b104803adec450bc\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"f32b136f4bde673f\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"3fc47d4ffbd2685b\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"5c8d1cff7024ef65\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"fd2aa87d13b3a0e6\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"1eed604602d497dd\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"f7dcbb6e487a83e3\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"809d86e8cf9b3485\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"ab465827072eea27\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"910e56940abe7f8f\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"649cdfd0e85a2167\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"7b41bdaa2174f21c\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"a74b341e7b19b444\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"77f6f003f78f50ae\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"d529725184af339d\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"df8ce92e7903465d\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"03fa5fda72777683\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"0bf8654a2406f44c\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"98bab1d4db238212\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"c58df7ccf4f15bee\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"1c262380c50f99bb\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"3f24a871eda92e7f\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"be596a1f54d6aad4\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"9b5f07cfd26bd4fa\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"bee0c97a33afe79d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"373c702285b66e0b\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"3d27326d0e819f2b\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"43654a255d9b6b7e\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"bd4ded1e94915844\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"911bc4444bcbf7dc\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"b9f12311f30b187f\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"c986037eceba0f4f\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"af9ea97c901ff2c4\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"36a34e0d7c125722\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"91885017d97afc97\",\"/knowledge-medium/src/plugins/recents/index.js\":\"7d3a8570f47dd70a\",\"/knowledge-medium/src/plugins/recents/target.js\":\"91558d5121953386\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"cb6a2d72a95aff90\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"fc8b1a940436ad55\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"b4da127ed4beed77\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"187d0a4a8ae33064\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"aff276496e90209e\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"ba910bdd7335d6ec\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"88d3e8bdae760803\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"d19e56280105c0ba\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"824d496f1b9ab5d5\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"9bbc6511a3b42cfc\",\"/knowledge-medium/src/plugins/references/index.js\":\"5eddba8d55fff3d3\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"5537069d26fde487\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"b4c936406d9f330e\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"e0ad6c315cba33b8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"ad91e18d05040b02\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"60d8774fe86731d3\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"4e9a97780353bd71\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"9a6a507feb6771b3\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ca23589908abd89c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"5a3c5872c46cf25f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"83d036f5cf917945\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"8eaeb74ef35614d0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"1f67dba42077f91c\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"f2539616a9953a5d\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"c57c3e7a84655645\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"03203d927bc577e0\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"437a444fa4e1f2bf\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"0bc60647c309a8a8\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"b3705f50ede4e2be\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"51de4d3f0cd0d7fa\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"f122771e871c4314\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"eeec210c6d41b95c\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"14e04d76c50534d7\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"b4286b1fa5394fb8\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"69809dac14570d0a\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"160c0974b271a28f\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"96fb6bff4fe86bb7\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"5dc8139283449cb2\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"d58bfa3c2b1a1919\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"fc0321a134097579\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"dc7e8f5b76acdfa5\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"0637d8426f6a6812\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"7d6cb280d944ddd0\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"65163ddecd919fd9\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"0046414775e5d1f9\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"d9102f7a2578f64f\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"c101a47eb8a5a223\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"91e3e235e7f5b3e1\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"b69884450cce35ca\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"0868cd0ee3c76a95\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"570b37577c0ebba4\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"6f9d4ecbcdcd10f7\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"a4ce7a7ada0e5458\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"a900da63c06cbd37\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"9dc0e7dae9e29898\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"96034c0bf9a6ace4\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"66aa20009ddf96c3\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"47750c27d4ecdcd0\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"25fdcf97d5b37954\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"ba802c8292799b31\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"d14aaeeee646b51c\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"661a883f91da29c1\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"59c1c0733adfd0aa\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"4ed7c6bb9b397df5\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"67f790f296987257\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"970be42bad83a55e\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"22be2ab62e76e279\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"32640dfc7f87609a\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"ba0f91076223fe3e\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"151f5232a9170f07\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"9fe2fd0fd33d4648\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"d31406268dace833\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"b3bc85f60fe8093a\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"c909a61770158627\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"ec493dd2fcecb4e2\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"cb51a9d016cc6514\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"0a085901538df323\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"4676809d3c759030\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"346673d6a4527c83\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"50d3d127658a2507\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"faab74d9b81ef0ce\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"9f99df4090064677\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"225e5eb6c9609a2a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"347f06549d0b0798\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"44cac8285f520375\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"eccc12efcf344373\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"2271b85709bd35b5\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"f98cb24f3306f2ff\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"d0db6f2e2a024de3\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"8fa2b787316064ac\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"63ed7637dffa3eda\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"307984e5d091cc4e\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"5b6b0a0d61e9dd52\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"4b42a0a8a2afedd9\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"feb4f58593cf4ca6\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"6c8f74c3ae580e1c\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"25de5f45678014ca\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"ed5a0cfe35ec4c14\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"58d9d4faa0019c45\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"c9416b8ee1e4646d\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"fe20037b25985cc1\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"42f46aa91c67c846\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"0c40996cab4c0e21\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"165b883d0532b272\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"68c1bbeed0338beb\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"773c05e9f51babd1\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"d89c27ec81568200\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"2c5b6995c65f9e59\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"666959241302cfee\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"7dbe9536642f9f6b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"15a8c29deefb4145\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"f1ed0d35e76e6d10\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"b8c560145a6522e4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"505391184844c08e\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"4ac51691e002b202\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"ee819adcc67dfdbb\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"ab28c1eb94098b7b\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"7f540022e6db0607\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"8e995acbe2c2dcd5\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"53c1ff064c69d80a\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"197c32f926b60987\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"013fa3bbf6e444c7\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"cf4e4dfbb7fb6615\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"a382a05815ac524f\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"48e7cb7a202cc22a\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"b2a7a0536dc47e5a\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"4523fb2133b95093\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"a6121fd5b1c5a4cf\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"f3b38bdc326beeec\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"b1555579f19d7d12\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"01f8aa20c87387be\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"f09857dee1785461\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"5fded8a18f447cbf\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"6c2264475de5dddb\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"135e5bedb0c58582\",\"/knowledge-medium/src/plugins/tables/index.js\":\"677bfc46e1f5e5c6\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"42d9b3fd09d5121f\",\"/knowledge-medium/src/plugins/tables/model.js\":\"8f5847d939138349\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"1ca04b3a819ea842\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"310198333d8a8b8c\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"1818affc49a1a327\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"3747df03ac9b6308\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"379bb86ada0e2ada\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"da1e90d1cc7b5d99\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"14adf5c6402a3af7\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"174edb0f4a703d2c\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"fb29254c3ef96625\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"c817c3e3a543e735\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"2ddace4cd78e1a23\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"074e23a86e6cc607\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"84b00c9c8703c818\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"a262acac1c74c110\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"ff28933a0442ef75\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"3095851928d0508f\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"a629124813cff0d5\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"baf34e4c0fb1bbcf\",\"/knowledge-medium/src/plugins/todo/index.js\":\"bae30384490206a1\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"89aa9e1a7534f257\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"ba6a6d0f9a0a67c2\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"ca0578186438e1b6\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"b05957dc877cbbec\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"12eb05a3b6183428\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"3c25956d0e688764\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"27e6bf448db9f94f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"eaf00495a8bf72e1\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"bc985811a72b158c\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"94fc9e9399885d37\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"8cb31b54a3f0c1fd\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"c23c306e16133319\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"f5efaa3da841b0b6\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"24329afb563bb942\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"9b113070e9bc33d8\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"8cab9127f801015e\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"1e631db67084986c\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"5a65d382bb82865b\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"94194ca9615c55a7\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"b19c87dfe8ce92ca\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"512855f6a82d4061\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"7d45af6fc53cd3ed\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"db1f15f5cff9fdcb\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"ea18dae556b8dd48\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"a8b517f20d220726\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"716f2dcf5a91f4d5\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"6cb043ff89afd2e4\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"e093dc7021bef0e1\",\"/knowledge-medium/src/registerServiceWorker.js\":\"f71e82856cddb173\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"08783ae45b76cfc4\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"2df7d2c1a04adccb\",\"/knowledge-medium/src/services/authStorage.js\":\"c7e91b68b27f63e6\",\"/knowledge-medium/src/services/powersync.js\":\"3e699f570711e55a\",\"/knowledge-medium/src/services/supabase.js\":\"b9f29b523d3f8059\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"5e7f8af0354b9a49\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"9b93021c20e98f25\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"d20b253bb5b0947c\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"6c88d49b299575d0\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"1de5815144776aaa\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"0d7c9e1d2788723f\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"5810a6956048ac8d\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"fe33866c06b140f9\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"c0f5f5178878ad09\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"c498f6f2b9ad8a4c\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"f6f341deeac80777\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"75ceb5769f9af1eb\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"a4fef7f016e5f474\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"c541cfca8af66a5e\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"eb1442faf1b1579b\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"6c419bacddee2de2\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"454eef92e35a5a89\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"5bc423ee3256ccf2\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"925f0336cf357912\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"7624a781b5eba9cf\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"640d3d5222d6ec8b\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"75aa546fb0ed601f\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"8949dc20c832c1d7\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"96fe5fc1319ced66\",\"/knowledge-medium/src/shortcuts/types.js\":\"11cda48ea57b65ad\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"95a4920e672c68d4\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d9a95a7116503b9b\",\"/knowledge-medium/src/shortcuts/utils.js\":\"9e0a0a6cf590dc60\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"86e4e875ded095a8\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"d0114bfa364482fe\",\"/knowledge-medium/src/sync/byteTransform.js\":\"f53c4bf6e60e9d6f\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"a00eda0ea8ce3e30\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"9c26a1584affe255\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"3e22096535d66e9d\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"09366450e19596b4\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"b53839eb29e6d21c\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"bf0db924f67c3d54\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"49ede46f9ec7bfe1\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"a5f63166d81494d1\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"977ce70c5289dbe0\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"63f98d17c93865a7\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"f17f9b715a9aa4ca\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"20606004737a179c\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"91bd395055aa32e4\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"38e10a6ee99d3b19\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"ed692b2783a37a19\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"4d17af3ab623ce47\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"c5f5cdad9eca8a24\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"2927800ea9e786d9\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"0a75a0188b23d6c1\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"b85bd631f895649c\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"7811f2d6a2b257d0\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"e4de88529c653975\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"97d060f36f904f4b\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"7c1200e77e682703\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"a6af46ccbb3baddb\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"2f73ef20bf4a82a7\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"7b993529235c4b36\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"4a23200b92d6dd13\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"1db66e88e5621628\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"c065a4f68467b469\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"f7b7eae14027e019\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"7913c115548cb737\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"f343836a93b37cd3\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"76eb990001485c58\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"aee1248168bdf57e\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"2fda15936db09374\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0fc94134e6877089\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"d39e33eb1e1b5ec3\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a6a9f6a8b533c900\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"a2d999d34aa63dc1\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"e225c21e8af2ea60\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"828e919fdd8ef18d\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"71fe3f5f8c82ab28\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"01541065f19de948\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"f40928f56e3ae420\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"b3908b4a5098542b\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"98fc635b9fadb508\",\"/knowledge-medium/src/sync/transform.js\":\"0438a2725f92d191\",\"/knowledge-medium/src/themeBootDefaults.js\":\"eed803bd7bb93fbb\",\"/knowledge-medium/src/types.js\":\"976a6068a80d746a\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"16ae4e331a3d94d6\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"7eff1fb1d77f03e8\",\"/knowledge-medium/src/utils/array.js\":\"bdb9ea15d9713f26\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"4a4a76e4f47bff92\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"5d14f703f998be4c\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"dc25a4dc97c7e02c\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"b205dcc267b453e3\",\"/knowledge-medium/src/utils/callbackSet.js\":\"38dbbc474f6802f9\",\"/knowledge-medium/src/utils/clientId.js\":\"a9aad06d99c30c79\",\"/knowledge-medium/src/utils/codemirror.js\":\"56c3f1636bc27ff2\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"0abd9bed79f3d698\",\"/knowledge-medium/src/utils/copy.js\":\"6cd713723251907d\",\"/knowledge-medium/src/utils/crc32.js\":\"b1319e6ae00fc63b\",\"/knowledge-medium/src/utils/dailyPage.js\":\"fd9ec275cef24360\",\"/knowledge-medium/src/utils/dbForensics.js\":\"9ae01ab62b2b8686\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"c3a6e373f868e231\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"a8c6c762c67b3652\",\"/knowledge-medium/src/utils/dialogs.js\":\"d467476a8ee7daa3\",\"/knowledge-medium/src/utils/dom.js\":\"8228466af5a91d53\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"77c5fd93546ca86b\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"806180546eef5c32\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"aeef9acadb04f0d7\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"33eb45e1ff6f2a0f\",\"/knowledge-medium/src/utils/flipSlide.js\":\"d743433d0bfbf886\",\"/knowledge-medium/src/utils/fnv1a.js\":\"e8e0743046058e03\",\"/knowledge-medium/src/utils/formatBytes.js\":\"632817905c070ac0\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"6a0b21e067ca2d71\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"689cd944caddfe95\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"51aadf54d7a1bb17\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"198f8380ad8d2efa\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"a14a1675282236a7\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"4d6f41ba82774489\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"dff914cc7547e01f\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"3e8f5770636a67b4\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"b2765b3f9f3b43b1\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"56e2e448b44017aa\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"b5f30f9ba2b281dc\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"621278508e4a410b\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"08d4393ad3321e24\",\"/knowledge-medium/src/utils/markdownParser.js\":\"0f9c0b87e01a154f\",\"/knowledge-medium/src/utils/memoize.js\":\"62d754a18ef545a0\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"bd3adefd61227eea\",\"/knowledge-medium/src/utils/nameList.js\":\"803a556622f15c37\",\"/knowledge-medium/src/utils/navigation.js\":\"1d63c49d9b438972\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"e97799d789240c9f\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"7a3835ea5eb32c78\",\"/knowledge-medium/src/utils/panelClearance.js\":\"bc31c40a3bbfbb2b\",\"/knowledge-medium/src/utils/panelHistory.js\":\"6d2ca87e8bb6379e\",\"/knowledge-medium/src/utils/panelLanes.js\":\"0de1146f6199f7f8\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"0af179cbdf97612d\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"1af60ba4c38c2b7f\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"f260328b005e90a5\",\"/knowledge-medium/src/utils/platform.js\":\"6a98809590e3879a\",\"/knowledge-medium/src/utils/pluralize.js\":\"3bcb997055a2c47e\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"f989dabbc3e0635f\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"5cb7cb96d76e61a2\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"e6eae6c7c0b2fc82\",\"/knowledge-medium/src/utils/react.js\":\"c063538ef4e0ffb7\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"235159cfbeda8be7\",\"/knowledge-medium/src/utils/relativeDate.js\":\"84bc5030b4923bbb\",\"/knowledge-medium/src/utils/relativeTime.js\":\"021d13daf6277a01\",\"/knowledge-medium/src/utils/renderScope.js\":\"36b94e79dcfce7a9\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"e3a22c1e9968aead\",\"/knowledge-medium/src/utils/routing.js\":\"c3a96702c672b45d\",\"/knowledge-medium/src/utils/safeMode.js\":\"8d286aad2977204d\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"d8e76ba713d2561f\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"e6175d18e424c5fd\",\"/knowledge-medium/src/utils/selection.js\":\"d3e114ecbbe64210\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"0231c886db4444ec\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"c5d33ac2d57a39fc\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"3d29751e877a16bf\",\"/knowledge-medium/src/utils/state.js\":\"f4dc05941250c202\",\"/knowledge-medium/src/utils/string.js\":\"b39101e8a019494b\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"d8ca8adecaf89b53\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"517fe08726b44d08\",\"/knowledge-medium/src/utils/toast.js\":\"c048ebe223883aea\",\"/knowledge-medium/src/utils/toggleStore.js\":\"8b6669cc13e49e7e\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"7af7da560ae9015b\",\"/knowledge-medium/src/utils/userActivity.js\":\"ea98fe1cd87dd564\",\"/knowledge-medium/src/utils/viewTransition.js\":\"2a7e6fc85fd44913\",\"/knowledge-medium/src/utils/viewport.js\":\"7536b9a0872e6347\",\"/knowledge-medium/src/utils/webLock.js\":\"928289253e3764b1\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"1c67b843c7c4c719\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"f8e8fa1996a6f142\",\"/knowledge-medium/src/utils/zipArchive.js\":\"ab8a49c4fb105bb0\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"74240cb1e05da0bc\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"c4f9dc8a59e675d2\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"ba60a64506adcaab\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"982ae99e5cdc0490\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"90509dbc9b8517f6\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"efe0887ef9f1b4a3\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"ad6149047ceafaad\",\"/knowledge-medium/src/vendor/react-dom.js\":\"a71f8624fa4d6a81\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"d2b62b4bf05315e4\",\"/knowledge-medium/src/vendor/react.js\":\"95120905521fd602\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

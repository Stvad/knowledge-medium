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
		buildId: "e22564ff8f54-d240d064",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"6a8a6e9b9799c1ef\",\"/knowledge-medium/index.html\":\"6a8a6e9b9799c1ef\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CanauB10.js\":\"3c9a82afb41c14ab\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"2f519ccff504b427\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-B6-nwIP0.js\":\"93e8254cf50e4242\",\"/knowledge-medium/chunks/FacadeVFS-CKOe9VDo.js\":\"79abee3ae22722a5\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BJnMkK49.js\":\"fbe7c9d97d0a0d29\",\"/knowledge-medium/chunks/MemoryVFS-LZZ0a9DJ.js\":\"18075c8f27f4ffd5\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BFdwiN5X.js\":\"b940c182b07a54c2\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BiSGRnDD.js\":\"f027743ee801edd5\",\"/knowledge-medium/chunks/Preview-BZEf1HFQ.js\":\"7b8038a1f9301f62\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BwdJ-kAI.js\":\"ceb4c0339a1e0c0b\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-C0D_EyAX.js\":\"53aef9b90de215a2\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-XDMP6tyH.js\":\"4eec21e484fb2264\",\"/knowledge-medium/chunks/freezeExtensionImports-Bh1JNE-W.js\":\"a6b6a6644b272966\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BK4aUgrG.js\":\"66b0465da6b12fe9\",\"/knowledge-medium/chunks/react-BP2YnQUw.js\":\"95486b2ddc997cb6\",\"/knowledge-medium/chunks/react-BgpM3IwV.js\":\"428e6d070a061f7b\",\"/knowledge-medium/chunks/react-BzvvWx5r.js\":\"bd5eda33b023a393\",\"/knowledge-medium/chunks/react-DoMFwGZ7.js\":\"d2985916343743c3\",\"/knowledge-medium/chunks/react-DoYRRQFF.js\":\"60f0e222f0b23789\",\"/knowledge-medium/chunks/react-Dxt1IapT.js\":\"5b2088545000e70d\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BZjwFsSY.js\":\"406d11db45ef0804\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Bffa341i.js\":\"a58389a2a4653e1d\",\"/knowledge-medium/chunks/react-dom-server.edge.production-D-5CNfGp.js\":\"6713d91034a2b476\",\"/knowledge-medium/chunks/react-zJoOclOA.js\":\"c67c2a3747f409de\",\"/knowledge-medium/chunks/server.browser-DyT4LAoa.js\":\"d1c8071de17a22d2\",\"/knowledge-medium/chunks/textarea-Ekyq3XTN.js\":\"ef5947b1b3528cb4\",\"/knowledge-medium/chunks/ui-BYlUc9la.js\":\"48ce4a313e8b9a88\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"95515da755ff5611\",\"/knowledge-medium/src/appUpdate.js\":\"98785a4feaf10f00\",\"/knowledge-medium/src/appVersion.js\":\"6a227b3dac8757d4\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"e09549f95108660c\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"08766ade62d9664c\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"2095c2dd9698153f\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"172e887950a54985\",\"/knowledge-medium/src/components/BlockComponent.js\":\"46290fbafbe8ccfd\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"60df70fb92b93b3c\",\"/knowledge-medium/src/components/BlockEditor.js\":\"b05d8164514204ec\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"9214aeb87cf6c53c\",\"/knowledge-medium/src/components/BlockProperties.js\":\"f6be327761bbaac4\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"21925482401fc5ba\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"e938caccce383a0c\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"73ad48a7c34074ad\",\"/knowledge-medium/src/components/DividerHandle.js\":\"1b059e2f32df2e07\",\"/knowledge-medium/src/components/DraftEditor.js\":\"c9f3747a0a4ba04b\",\"/knowledge-medium/src/components/GutterPill.js\":\"75225924d1db040b\",\"/knowledge-medium/src/components/Header.js\":\"a4e3e926972238de\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"4a3ecf65ee1a9a4f\",\"/knowledge-medium/src/components/Login.js\":\"64ee7cd9e104fe37\",\"/knowledge-medium/src/components/SourceReview.js\":\"8f794f55be5bd0ff\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"b0027f5ce4029e63\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"7ac82c11d648c0a7\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"2a140334a60a30a1\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"8b729ad81a74a43a\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"903d0a6af213bacf\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"4f3a7a3272fc4065\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"f6a584029e8bce6a\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"96352ad25fff8332\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"7cea0b5377670bd3\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"286584fd43392a77\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"5bd81441dfccf0da\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"154312e24cc3062d\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"9739edbcdce060ee\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"8ac47cbb0b78c06a\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"c7e8e61e0e81fac0\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"8840847b3993e82e\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"43fa912a7d3bffcc\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"fbea8df32ad6c3a1\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"ab4d2bb21b908eec\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"2de3cce9b548ae53\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"7a5436b982b17787\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"3749a6dc970c8b00\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"a7920aac21fd96d7\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"3da5b11e080cf2ad\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"3fdfcd0a684c9c45\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"d8867344c8515b5e\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"364b9f6fa5dc12f1\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"9104c631aed9fd13\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"966f89dff17f4de0\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"9508bb497d09ff9d\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"8ac7d5645939b8ce\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"8cac378816dcc682\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"02b12e015d0ccd2e\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"cd0dc4f299265780\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"30c8caba6d73d533\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"17e762cfcf48e407\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"c2e0cf00d7f4c96a\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"0c2637902ee1b1cd\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"76fe66d3cb031bca\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"797a4a6ebc1c76c0\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"89093b77e83b3428\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"74a27c5f17457cb6\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"44ae543a835878b3\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"a57b0497ab69f264\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"d4aaaef8f8161d1e\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"6c428032b9159a1d\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"35038354d10012c5\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"c94732bcb06bb1fd\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"5c8223d8343b315b\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"f0cff6a54c912934\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"16f2b718cfd6094b\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"924590a43775703d\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"981e7979ff3e4c95\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"79e8205b5adf2529\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"7c0d4f7bc07bab51\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"bf884806ac998722\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"145a9bc057accaab\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"2747bff74544f7a6\",\"/knowledge-medium/src/components/ui/button.js\":\"ab89badee514f6ca\",\"/knowledge-medium/src/components/ui/card.js\":\"9d37282f4d5105b5\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"6d26ce1a1680f8c1\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"0491ec2802f81575\",\"/knowledge-medium/src/components/ui/command.js\":\"1613601a097330a9\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"618771e283cc1e48\",\"/knowledge-medium/src/components/ui/dialog.js\":\"ee1f73ff9ebf06e7\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"82401ac649d51c88\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"35ba5ef30027b701\",\"/knowledge-medium/src/components/ui/index.js\":\"c8c21151a9f31b78\",\"/knowledge-medium/src/components/ui/input.js\":\"c08e95fac0824870\",\"/knowledge-medium/src/components/ui/kbd.js\":\"68627e07eda3c37a\",\"/knowledge-medium/src/components/ui/label.js\":\"cf6abc22ca8fd99c\",\"/knowledge-medium/src/components/ui/textarea.js\":\"2d7548a108e15acc\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"61a6a391edc81c01\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"d2b115aa9a5cdc26\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"b3f26add79cb1596\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"62b33d3aa5ce45a0\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"b6a1aa0687b05c31\",\"/knowledge-medium/src/components/util/error.js\":\"54f32791e5bf9ab1\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"aa39c177a7f60ec7\",\"/knowledge-medium/src/components/util/suspense.js\":\"803842f1a721011a\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"fd2ee560f92e6692\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"5a19e3a552356086\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"b189729dcbeffd3f\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"6452fa0845ebad92\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"6d8c40bded424a0a\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"9f4e9fa85298a064\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"96893fbe841b464c\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"613dff0469c73c89\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"9cfa87d0520e0663\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"de3abb077bdea7e0\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"8b65fa6e6b43b3b7\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"6236062da6603a6e\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"6651ac3ea22193ce\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"e348218565c3fea9\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"a7689ffe1ee693ff\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"3dd815a6952ed855\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"2d7c63a27e3467b3\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"f3e3879fc5fd1230\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"1da4b69557e9efc8\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"49171edf196373e9\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"a5e55f1d37b0b5ca\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"ae2d00a8ccb1330d\",\"/knowledge-medium/src/context/block.js\":\"3766dc582b6e8902\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"10ace1b2258909d7\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"149f16db0c3387f6\",\"/knowledge-medium/src/context/repo.js\":\"e5cc8335e2aa9e6f\",\"/knowledge-medium/src/data/aliasClaim.js\":\"be2fda9402a65aa5\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"34940f66d63213d8\",\"/knowledge-medium/src/data/api/blockData.js\":\"77baf0d276a07984\",\"/knowledge-medium/src/data/api/blockType.js\":\"51f2db4adf4e2fb1\",\"/knowledge-medium/src/data/api/changeScope.js\":\"0a085ae02436b302\",\"/knowledge-medium/src/data/api/codecs.js\":\"b3f3566d23d95aac\",\"/knowledge-medium/src/data/api/derivedData.js\":\"1b87a8465cf2cd7e\",\"/knowledge-medium/src/data/api/errors.js\":\"c91213e83932a407\",\"/knowledge-medium/src/data/api/events.js\":\"255cd60dbd5f8504\",\"/knowledge-medium/src/data/api/handle.js\":\"c2c7c2bccff7fa34\",\"/knowledge-medium/src/data/api/index.js\":\"a714262a22eacf49\",\"/knowledge-medium/src/data/api/mutator.js\":\"6d4b65ca0d85cbf0\",\"/knowledge-medium/src/data/api/processor.js\":\"f6231eb7a0d4bb9b\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"d3cc515f4dd156ac\",\"/knowledge-medium/src/data/api/query.js\":\"44d65a24809a1056\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"92dcd27a3caa71d3\",\"/knowledge-medium/src/data/api/schema.js\":\"c2c7c2bccff7fa34\",\"/knowledge-medium/src/data/api/tx.js\":\"c2c7c2bccff7fa34\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"4911ca429dbf9042\",\"/knowledge-medium/src/data/api/user.js\":\"30f3e85879239022\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"5fd45317e1132159\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"9cf1d519b8d41dc3\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"c82ef200bf8e0861\",\"/knowledge-medium/src/data/block.js\":\"b650ff45573228b2\",\"/knowledge-medium/src/data/blockCache.js\":\"928170aa7e226f28\",\"/knowledge-medium/src/data/blockId.js\":\"08b1f66b1526883e\",\"/knowledge-medium/src/data/blockLiveness.js\":\"726a468a3f13c437\",\"/knowledge-medium/src/data/blockMerge.js\":\"fa30558dab158ef2\",\"/knowledge-medium/src/data/blockSchema.js\":\"07cd9719c6f2c749\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"3c1b1772ed3a3e6c\",\"/knowledge-medium/src/data/blockTypes.js\":\"8419396d0174a2a4\",\"/knowledge-medium/src/data/childrenView.js\":\"00e6786b5ea98fd3\",\"/knowledge-medium/src/data/clientContext.js\":\"7e896ef7e2c30fcf\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"065d142503b5e349\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"26396905a564d925\",\"/knowledge-medium/src/data/derivedIds.js\":\"3b85a3a812c18b64\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"0f0a48a5d8ea6af9\",\"/knowledge-medium/src/data/facetBridge.js\":\"be6d2510b06238f8\",\"/knowledge-medium/src/data/facets.js\":\"82af997b680bfdba\",\"/knowledge-medium/src/data/globalState.js\":\"4b5d543a31219b34\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"6faf2cad681905de\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"7e818a9632075c4c\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"64ff7e630e80dc3b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"2680f71b720873a7\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"619fd794c35bc7b2\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"93abc05a76ccb691\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"6c84aedd1acab533\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"af470a3d3f4ac56b\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"c0ae1e87c24171c1\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"8f0276dbfa07233a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"784fe707df7b205a\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"84ddab764d18cf9c\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"73a4e473eb424d15\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"6b84535812fdf4d0\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"01f622df50431fc6\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"a965e1c68564ad3c\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"f42bca1c3963fb25\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"be3b20d74d7c7419\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"969ce2edd1fe3d2d\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"2b310574ed637524\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"cf0a03c2e2f8ba5d\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"9d148c1376a82341\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"f7375d2f4a9744c1\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"1b275c4524fbfdec\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"0be0a2dcfe4fcd5d\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"938bbc703dabb5b1\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"f3c8a2991adcfc91\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"0ce13a73f526596e\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"7693dc73e223c1db\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"b36ad076976632ef\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"3139142c4bbbb7de\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"0888fb95503e9e08\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"7d54ed2e5a1bc103\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"f313cff89cafd248\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"26de9a37705ba594\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"553e6d7aae07df47\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"a000a077f00ec08c\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"318c5af355f3dc59\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"47bb5571163d9f99\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"8da5bb00660a4110\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"ea184a37b1b7fcce\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"ee1ded37816017b7\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"d0ad8a3089bd6cdf\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"ccf2387b4f0f80e2\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"adde60541ec02c43\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"26967d07927e6fb3\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"bdcd48f96cb1d1f0\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"c0b6121b44d2efba\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"6bf767367e8e6f0a\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"aa8d8855497f276d\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"8baa88926ae58893\",\"/knowledge-medium/src/data/invalidation.js\":\"ccb764d3c1e60be8\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"7cf2037e8d7b1d11\",\"/knowledge-medium/src/data/kernelPage.js\":\"a00238999632345b\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"6a42d3b1f3a940a0\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"7e8b25d51860442b\",\"/knowledge-medium/src/data/localDbStorage.js\":\"a95df06fc400f082\",\"/knowledge-medium/src/data/localDbVfs.js\":\"60c42e14dc3c8af1\",\"/knowledge-medium/src/data/localSchema.js\":\"db00b29a6a1ea059\",\"/knowledge-medium/src/data/maintenance.js\":\"caec9e763905bf22\",\"/knowledge-medium/src/data/mergeProperties.js\":\"57f63061980f2f66\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"b24c9d5a6abd65e3\",\"/knowledge-medium/src/data/migrationsPage.js\":\"b3f93f477824ee4f\",\"/knowledge-medium/src/data/mutators.js\":\"4b18719a3777e057\",\"/knowledge-medium/src/data/orderKey.js\":\"afdf69bae5dc7146\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"799d93d425c44ccd\",\"/knowledge-medium/src/data/outlineSurface.js\":\"1038c5295d85ddf6\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"cb71a9d6fc0679ab\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"adf2d91081698be0\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"99ee4222a7d944db\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"ba3ce52c5b812f81\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"7b5c180c46cfd623\",\"/knowledge-medium/src/data/properties.js\":\"7ec5e755020c2c31\",\"/knowledge-medium/src/data/propertiesPage.js\":\"f4240288a6936290\",\"/knowledge-medium/src/data/propertyChildren.js\":\"8341f40c925ca892\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"a54122e034dcc0a7\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"1f6aba916291252e\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"aacf24dcf20a547c\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"cb4d0c094f1dfdef\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"ecf587e90b087cf5\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"2be83cba0724a6f8\",\"/knowledge-medium/src/data/propertySeeds.js\":\"3227d86e2e00ae2c\",\"/knowledge-medium/src/data/recentsPage.js\":\"ff9c974c4307c3f4\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"7443633f6f4a1931\",\"/knowledge-medium/src/data/referenceBlock.js\":\"fd1f3f6b79967ce5\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"6a0e968fcc74bde0\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"cca36d104a8dd95a\",\"/knowledge-medium/src/data/repo.js\":\"995e105fc66b3061\",\"/knowledge-medium/src/data/repoProvider.js\":\"6dcab04ede9fd28a\",\"/knowledge-medium/src/data/rowProperty.js\":\"e1e123beb2d55eb4\",\"/knowledge-medium/src/data/searchFilter.js\":\"cc9ec6da04012ba7\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"7a6237da9068ea90\",\"/knowledge-medium/src/data/stateBlocks.js\":\"59c17c0c76a2aa64\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"de1f0336c6da048e\",\"/knowledge-medium/src/data/structuralInsert.js\":\"09dad7d522125c1f\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"936b9c9cf617b304\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"ff6f204547171fe0\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"0f4d2b0f24a9b5d7\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"e123a55febaa03b2\",\"/knowledge-medium/src/data/targets.js\":\"eaf4fad08fdb913a\",\"/knowledge-medium/src/data/typeColors.js\":\"9d5bcabaedc1165d\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"eb69605128e41592\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"94cf63b520e1e7bf\",\"/knowledge-medium/src/data/typeExtraction.js\":\"406b0b35bd47aec0\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"7afaf001200106e0\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"723c63a735037885\",\"/knowledge-medium/src/data/typeSeeds.js\":\"ee520786dbe3301f\",\"/knowledge-medium/src/data/typeTagger.js\":\"3465f0d88e63fc17\",\"/knowledge-medium/src/data/typedRecords.js\":\"53333014cd59a103\",\"/knowledge-medium/src/data/typesPage.js\":\"661903d7ddef7e64\",\"/knowledge-medium/src/data/userPrefs.js\":\"4d71fe545c16c48a\",\"/knowledge-medium/src/data/userSchemasService.js\":\"98e0fb7a0b4d85e8\",\"/knowledge-medium/src/data/userTypesService.js\":\"be5444d408865a16\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"5754bf1ec6cd999f\",\"/knowledge-medium/src/data/visibleChildren.js\":\"d4c2f799ed5fc5f7\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"30147e93f56fb0c1\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"2f55b6e8a1b6958a\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"3a297700c69a498b\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"be4699aff62389a2\",\"/knowledge-medium/src/data/workspaces.js\":\"773bdf00b11bf954\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"5acb1277f9c87059\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"1ce731b608f0d5ee\",\"/knowledge-medium/src/editor/atTrigger.js\":\"92fe0b38df18bfc7\",\"/knowledge-medium/src/editor/autocomplete.js\":\"1661406fbc0bc702\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"a22a3d729013a2d5\",\"/knowledge-medium/src/editor/contentFlush.js\":\"dc1bfc83df70d46b\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"19f3cca7127bff79\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"360d9e92641374f6\",\"/knowledge-medium/src/editor/insertImage.js\":\"9fd3c4bb52f1175d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"96a133a0d3237644\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"040c65ca609093bd\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"5026d57a8876ba7b\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"12d481be9812024d\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"1bb09758dc4160df\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"d003cd8a95d98640\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"2a0a79d8f0963b86\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"4bd7e33c208fe6df\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"c11b5d42a4b25dac\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"86bbbdac86ab42ab\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"f9a34c9ff7d1ae51\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"105724e5d0252898\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"2a00c95e8ef5081e\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"bd7b6e154ee7b8b5\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"810b9d1670e7282b\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"308096972af1bcb2\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"8a0b02191a78d429\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"39f33ac1c056bf13\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"22bb43a142e9932f\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"fdc22b4a2fdfc696\",\"/knowledge-medium/src/extensions/core.js\":\"dc4f6c4fc2dfd6a4\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"ec392cfbb218c04a\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"f95dd6cb0dc32af8\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"8130fb063bcbc30d\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"5ada78d0884d3bae\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"525e6074c2f1c6ce\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"ccf6225a40cf926e\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"41fd4c259fa5b8e5\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"f0a0c9cfad0831bb\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"8b5d1e0e3a4319b2\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"fd7680bbf963d6e3\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"401caa99603dc944\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"803fdbabacacf74f\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"967139f1f01c1239\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"ca5a0a2686a14972\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"7000d12a139fc351\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"942e7cf815a167b2\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"457e56a5e77a7113\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"a1e1208c76ce0e50\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"098627798a4b0d09\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"21f3e47173883f63\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"c49adb8906edccbc\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"86b2566fd82b5ab6\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"c77aa4bc0cd1dc94\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"4ec62cb884ad2c21\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"19dc76f548d97314\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"5027342e2d846f89\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"766b8ecc3fe76f0a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"9df027f4f90277df\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"1d02ce5eff732710\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"09b7ffddc7c5758d\",\"/knowledge-medium/src/facets/facet.js\":\"2e68e22fcd26e148\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"bdb5bdb83318f79f\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"ef6b427abe231e62\",\"/knowledge-medium/src/facets/togglable.js\":\"52f5cc3e9748af2c\",\"/knowledge-medium/src/facets/variantFacet.js\":\"ed80dd67cf825abe\",\"/knowledge-medium/src/facets/verbFacet.js\":\"2e1d71aff5a80608\",\"/knowledge-medium/src/hooks/block.js\":\"e95b1b28a5ebe075\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"338624967f572438\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"55b399be21a0d431\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"ccbdc270b19bba7b\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"9093d5eaef590fd4\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"940358e891254ad7\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"2fffbbdfca909700\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"750de56951796800\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"5563bb49cd26bad4\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"4cd2b51465ba9bb1\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"fe84ee58e5608cc7\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"ae5fdba83321fb45\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"f351e8f3516d7d35\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"774cb9806796b977\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"e693b541a49894ce\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"52686db5762a21e4\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"976e996de4e8dc28\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"52dd6638517f3861\",\"/knowledge-medium/src/lib/utils.js\":\"cbe8289695895422\",\"/knowledge-medium/src/main.js\":\"715490b3e3073252\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"fd08904d48c75025\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"02568e9e5fe92745\",\"/knowledge-medium/src/markdown/context.js\":\"f494cb778b9ce509\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"c06a07e2b08419b8\",\"/knowledge-medium/src/markdown/extensions.js\":\"9477668b89b60d36\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"11fc44fc456fd676\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"fa2bcac0641fd5c3\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"e57da50f25e981de\",\"/knowledge-medium/src/minimal-editor.js\":\"fb4c580eb1f0363e\",\"/knowledge-medium/src/paste/armedCut.js\":\"cf2f6fd8fd9bb3f9\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"540152eb8344da5b\",\"/knowledge-medium/src/paste/clipboard.js\":\"04048979a21847e9\",\"/knowledge-medium/src/paste/decision.js\":\"a35b7ed725d6aba2\",\"/knowledge-medium/src/paste/operations.js\":\"f7ac9f7970f7d1d0\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"2e00236d406c9387\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"6140a560c1039668\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"7a996a98aa8e0c35\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"86cd2596a09525dc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"410f7460beca0f83\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"7a90da38851d9bb3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"f3eb8384f0ea7443\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"2ecbaea81c81e67c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"0e280e355ffdf409\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"87ef07c3e01f13ce\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"70f11f1ebb8d2f25\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"871b4ee8e368b1d4\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"c58a224472af9a62\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ea2d22ad24b5035a\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"a3b5664ce2c4b187\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"f91f14fd786785b7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"4c70a8b24b3c1aed\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"6487cd0dd050d19e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"565a4dae7945e645\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"3fa630c730029256\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"a57e261219e74009\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"550f6d986da05db3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"c12cb70af910a982\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"2027b0cded70be33\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"bc2ead299accc640\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"ea941d0b292ef9c1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c59b3f86a4b0457c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b929814b5322d1bf\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"3b26da1d2855d8d5\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"0f51e4c812614160\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"eefd6c727275b26a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"4ee9d4ed00c2a97b\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"0ed2dca6007f6a7c\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"782578a187f8d74f\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"aaf96f93cd19fa53\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"b7b7ed100c1e5e4b\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"47dfdae036c7c6ef\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"18ae7bf658973db5\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"32be577ff4eca023\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"2c89562bbd63a3bf\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"45af672ec32cb39e\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"b90f762c5f1b3044\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"2a89dea2965329f6\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"3ce51e39d8eda062\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"c60c0deb910aa055\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"c5dbef2fec0a52e0\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"c10e697368003d8a\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"04518d61b82051a9\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"a0fac7395dc6d80b\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"c4c54e8f96cd3418\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"347ffccb69ee45d9\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"161a59bcfa3f21bc\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"3f76d43ea745c859\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"4951f0dee3902027\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"56c35633d5d38b88\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"b6354fca3951fae8\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"4b9605364faaecb7\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"76f010148c2f57af\",\"/knowledge-medium/src/plugins/alias/index.js\":\"04677a02b9e7da6e\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"17c0561e0754341d\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"18215331faa9d9a3\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"e600eba472ac9a92\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"d3c0dee993c96407\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"084f030b9b9eeaea\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"befabd2c4d0ae8ac\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"fb0b6856fd55eeff\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"6ea73f852a0ef90c\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"8e3c38127376cd4d\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"718aed4ef76c868a\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"099a5958a1eb8d69\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"a219107a19106f10\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"482d7a323a62daea\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"d8b0886579f3a90e\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"288898d928447882\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"45ad98001146ab27\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"ffcc069fe86658ef\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"2eaa0b830d28a6c2\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"b5ebb9b00bbeffe7\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"554a80167b7d8d8c\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"dc02edc1bec1559f\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"77ddc2dfc73bcf39\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"5f1dffe70dfcf800\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"82e43b5483158099\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"a4d7738a02fffc23\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"9726a7a039357d76\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"279e9913e8ab5e4f\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"765f40b4a2b7fdfc\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"8e518c4f8532744a\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"76a6b852437a35c4\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"b9d470fb503310fa\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"555bcf6c884fa67e\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"2de250babd122369\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"4fd58923705b5168\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"937449c23cceb0dc\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"fba39aa3649158a2\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"d59c02affadb33f6\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"1511125b9baab506\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"8b6d08e707cf3c66\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"c1a8990836fbfbb6\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"770c706379491391\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"3e2673849018b467\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"44fd1ce93288358b\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"590e053473c99222\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"e510a8391e59b619\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"0ccf159a4f4c7629\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"073c6e93c7f59a91\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"f1c9671118e4d785\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"de699ac1f3eeb9de\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"d4d06192137e681a\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"5d5ba7409ccdd26b\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"022ff35932c56157\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"2738153e3eb7161d\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"580c426217028972\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"6a38b2325427c6a1\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"df924d04a91fc542\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"a95f6d30d2a4a457\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"7a22d6d43e14755a\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"bb5f605914276a1b\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"73367f4528c0336b\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"349d410aeaf5fc52\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"de52cb3030885660\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"750cf468f8bd7069\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"c8866fc0cfedd5db\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"b496398f8d083068\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"efd1af4295c0be94\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"6035a533672d0ac3\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"125efbc12a121bde\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"80e43388c49a57e2\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"18894ebee28307e4\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"9047f335a2dbe17e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"73a12aa2f9953396\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"bd6b58c294c3de2f\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"42e02969ea90d5f7\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"f773c426383691db\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"f61f6c74ca59248f\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"ebf721e018d098f0\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"f65cea1c9c9b13e4\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"b7dbe4851d078e4b\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"d7a2ba3ec6c1e3d1\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"cfcfb8c18cfb3447\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"efb7966be972e0c2\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"39474df2ecd02076\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"d67e46db46724fd1\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"100db1cbe0bd551e\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"db519a51805cd438\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"70931ee13e571fb7\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"92c3a578c8979ec1\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"87f9f95658980344\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"8c1ecf62fd702c8f\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"5a8199646d87daa3\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"4a4c8f176563b53c\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"1962a2356e71b557\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"1e57999b801d7898\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"6134e72b07a27077\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"9d1f461fffab6f27\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"3efc582abc0f96ac\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"6fcdafade0f3aa43\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"773f1a481a2feff0\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"956efcc1d81f49c2\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"5811281ff996198a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"45f30ee6c1f1e246\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"8fe6c61dabbefb34\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"abd1234e19acfccd\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2e1be182fffd5061\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"d7587005960c187a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"17345f141c45f2c9\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"a02c1eb2cc8d9331\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"81195015268c748d\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"48551413c61c68b9\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"afa0f40b50f46d6e\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"02d5776e9ee0f794\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"c8167ddfd09e8461\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"b196164d74119484\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"e951500aa771060a\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"ee08aded1fe29f32\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"50c1e379cc6457e3\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"a6620371ec0884ad\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"11706d2343c4f235\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"18025915bc4b279f\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"961efe276df4ceeb\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"05a2c7c5d5f30be7\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"42e6c34ebe2187d5\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"cb694f2da9bec8ee\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"e3b49f9bc4f9d420\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"da40d77c989e2c86\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"c33a266a7fdbdc18\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"926f0744751b30ef\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"31ad2dedb2263ecd\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"f5f0bb3fc4518e6a\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"b73a189d0ca16b51\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"2c12c68d6d495319\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"2eccc6cb0ef672ae\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"624061dd02a8bc67\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"2c0edbb4c86556a8\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"72cb08ba164a0be5\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"95b8d8098eb71782\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"bd0db326c409805e\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"982cc791d80548ca\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"2a072ac50fb1e6dd\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e6e2de6511092f42\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"ce7d513fb8de04e2\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"25a1cfa4df849a2a\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"f88c39a28760b679\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"e98a1627f64e8ce0\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"7c9b5fb594442f67\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"b277ebd6360755c9\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"353043b6045f751a\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"9379190d6d19451d\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"e0f586abdc7896d4\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"65a3c871c89995e5\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"8512e91413691366\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"ff67b047eb2940d8\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"caba4de78b3277bd\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"8d94678d74026fe8\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"27583d6e64b52602\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"98680d18c464f0f1\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"f065c457309c09a9\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"96544a7ab564423e\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"a5765438d628b90b\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"4a0e999eba664a2e\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"d8f95a812bfefb04\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"5b326d92528a00c8\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"e8abd6967d47e4c1\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"64e9c11b63c9319e\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"1c5c438e30d0b759\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"abe006ab8b25f8bf\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"87c4ddacf4b0c1ab\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"1dcc0e2513c69327\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"983df81b03f4c95e\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"24f678c73469e12a\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"20f4b442f1dbba1f\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"99379a4c331f67e4\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"0d8b4080c469e8bc\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"9f7417113d46328d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"2aaf87c5a56f18f4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"58a085ab0e76a8e3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"449074702364de7c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"000e9522653bb62a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"f51d612bfbac1402\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"7a9440a429cc574a\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"b706f685e62967fd\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"0ec2dc455f4e83a6\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"98dfeb368810b4c1\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"46a3118b247ecdf1\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"04d04d474659bddb\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"9d6fff9af27fcc1f\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"8176cbff568a6806\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"5bcfa31dea52e6b0\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"2f89a423da2e67d3\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"7eeef447b4ac956d\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"efb7eb228804e8dd\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"def4679967be87d4\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"ee6a5f0dba7494c4\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"8c5d3d403f40d80b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"95127e51838d0674\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"1c506101c96160cd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"82dde0d7227ac43f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"2ba74c6aa9f36279\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"b3d457797685732a\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"7b7fde21491cf2d4\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"340ea9381a6748b7\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"99e9ee02accdd762\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"18e99de84050dc2b\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"b74f5b38056bc310\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"c3834dc7435e6238\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"01d4a54d2a2e5dfd\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"7ee3f73f9a0b2255\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"dc18538e4ce7d85f\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"8223397815e6e378\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"d1f06c59eea6effc\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"fab5d0376a6786f9\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"316828dbcefa2614\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"4cbeb8e07f57391b\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"5e901d6d30c7eba7\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"27fc2f558966e05e\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"420a53c43891d8d2\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"b8c981a134a53c87\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"e35f5d8c454caba1\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"4f6ffd06e6cc124f\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e85b96badbca0cf5\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"c52c4b1f0bc82589\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"e4fc1ba9de7302ad\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"d217123b8e09ba00\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"4c3c9de6eb5bf6e3\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"e871f66a334413ad\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"05b030105c4cd1c6\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"d691a7f50afe2d9c\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"59696a334ce1e362\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"794f5e58a22415af\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"d3e348ef42e1ae85\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"fb3e105c190437fb\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"801f80ae3c3559e3\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"c738598685f4056b\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"d3b394bc44c782c6\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"9d21bbaa1d6f433a\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"5488760b61e920cb\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"8dbcf4d92ca0aafc\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"1ddf2ef79cfdf4eb\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"af0a8fa268385673\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"c93136a608fa1f84\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"7668bae219a0cb0d\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"018572e683993033\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"ac75e58645b12fec\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"a6de259d4f7a4492\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"e31ef1e89d622370\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"ae71914bd180559d\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"e3ef3ab6182d178c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"8b53fdca45ab8f49\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1fc38fc5ccd86b1a\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"30bb55d96c47bd11\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"b8aa718651a014a0\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"cd8810c603efc96e\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"22d396ffebe72c4f\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"c1e28dab8b4b411c\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"adfbd0a21cf1fe8a\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"06a3ef15647682db\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"54c562dd7ffa8213\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"c7f1110c8dc893d0\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"90e9f798addf0cf9\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"dd6ea5a978e6fb5f\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"9dacf91269f48f1f\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"3da20a64f3890684\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"f2868687e6be97ca\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"949013c28825840b\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"4407671bc3ed2ac9\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"59f7880a9c7a5c1c\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"6c91032428748feb\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"e63a6117d00de85f\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"aa9becea4879d66f\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"be1e67f99aaf73d9\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"02c6067b105e9728\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"0ac1e4df0b3e6790\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"502df2a1aff6a644\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"a31488b8d8d9fbde\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"136752b9fec655dd\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"25c4a14bf78756fc\",\"/knowledge-medium/src/plugins/geo/index.js\":\"f9499ec16262a2f8\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"19ccac90e958b0c7\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"47f97492e695d3c1\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"08d981c6974e3291\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"f2c1580342eb7005\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"978b69358593831b\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"51307f320ced0fde\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"60fa257719745da6\",\"/knowledge-medium/src/plugins/geo/query.js\":\"4f092a06fbe893d1\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"fea02cac9f985920\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"a9deb458ee555ded\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"25734419ad10a399\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"a1331b271eab5a60\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"6b9eec27507e6d26\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"71f038a8cad8902f\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"f82a02e2d023843a\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"ceaa8a6d0a29b807\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"d2d6483562db9b2f\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"9905f0a720818b7a\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"f81dfcad64c981ce\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"bc1ec94a86a153a6\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"9eca21066af349a7\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"e36bd7b9140b8caf\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"6c2de60d6931799f\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"9d2934ba2b31b50e\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"453f3abc89010599\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"ce48d659215cebb8\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"72417872fabc134b\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"66ea7fec7782c727\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"29cb3a1daf679755\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"e8a1b58ef9ccd9e8\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"82eba66990bf8e7f\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"c59cd0f9f5f5dd93\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"d5bd06d1980f8ceb\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"d8c69de468da14e5\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"2276f5a5fc6ee067\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"90c5b375271e0d1c\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"d4a93ac9faa90e92\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"bee8df2ef4e05d54\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"be8c0b786faef61b\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"489c129021e25533\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"d6a95da96fb8914c\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e0dd8331d241fad2\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"c6ede2c3cb01aa89\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"33ff574b5fa1b3ba\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"60f96c0621297dd5\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"baf8152fd37069a1\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"9cd2bef5d5a70800\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"676ae938090222e6\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"97094d10cfce3b8e\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"d3300c9073528a26\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e8c55f56b306c54b\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"e5eff96367f096a2\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"650910ac535ee677\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"d04e4d9da3df16ce\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"ea4c61d97e3f8d07\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"d6c9c5e777c9551b\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"89d198408624f757\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"75f20182d9bf4ff9\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"526073fe5c7017fb\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"44e334b977d85859\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"73407ec635a20dd7\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"cfe026697957ed4c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"2617900da7742dd9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"fa5e7a67ebd1dc52\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9899dc556d11ba52\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"1383bd3257a98d90\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"90fa75ce5b53feef\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"69cf4a5e48065686\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"08f529b865babbb4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5a9c29c121424b05\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"2e285d45c8f35833\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"8a3fcfc14bc84ec2\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"746b233f61012b97\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"573012b78e5ff79b\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"c8c1ac1a2b12a373\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f91e453eab758475\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8707ed45b6afdad2\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"0cde2e5ff7de93fc\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"d43d2e1009c98f44\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"06bf05953a0df779\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"f9bf35f2881e069a\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"2726d18fd165d8fb\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"e90475faf901cdea\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"7948dd66fa1a9597\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"1b98c39473702394\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"b2d995899bf1badf\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"f0a78f68c2496c20\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"7ac17842e3a16948\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"1d9466c92d3f891d\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"8c4025e5a51e86d0\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"e903dddf38899c16\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"8df3397175a4e724\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"19e6f0bffc95d7c2\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"ae4a7f06d9b978ab\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"004176e9cad8df5b\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"e49528f5c7faaac3\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"7a1439232f556fd1\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"e24702ebda41bdb9\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"0dbf67988b3475ca\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"cf9b20d2026f16ef\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"922437e63de3f420\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"aff0cb9f48a850c3\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"525d8a6aa68cc000\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"03fb75bfcc9fed80\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"3dd730196d5988ff\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"d4ede650a1a290f4\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"ea7b5d46d0c92045\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"ac31a2ccedbc1da5\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"478dce1f3eab96a7\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"0d13e18f7ae50f7d\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"1ec7e59f4553b40d\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"c161622945bd08e6\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"92571226573d25e9\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"e7bef8743754e683\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"0f9270dc28a09bc7\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"a6e6570796ac2044\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"d6d8317da822680e\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"66fdf1b9e0cc7e03\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"cf16507d9a8532b8\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"f041f47d9c41926a\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"e50a21c762292b93\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"528f98f4d1ba7b78\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"5c6e0b489ffa5080\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"f720062d4b90fc74\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"b44642c3e19aa751\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"45a688eb14ea037f\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"54db53d738673e7b\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"0c4c4207ca5fe1c2\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"f93060b24ac9f378\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"5e88a189883ccb43\",\"/knowledge-medium/src/plugins/recents/index.js\":\"51bf0146cd562a69\",\"/knowledge-medium/src/plugins/recents/target.js\":\"c18d7f7d9177bfe7\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"34caf3768578d3d4\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"782e4c9e4f06d0a1\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"36b22fa67a763001\",\"/knowledge-medium/src/plugins/references/index.js\":\"58c526dada4709ea\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"a4e3ce301cbd1b06\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"dbaaabb1f175b444\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"02d1429c487cb2a7\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"900f55fd26045eb0\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"84c737ff14027a0d\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"19cf522b5efd2a9c\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"ad12b2874d53792d\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"3504247c65b4987d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"e90a2df64b5ad992\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"3839acc8308c3790\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f1f007ae0fb98ec8\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"95d2d89a31c71b0d\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"b018a5fa909c7aca\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"46851163c95ff969\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"bd7d908b5d013b92\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"497e9add84c591aa\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"db4a8564a4b8433d\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"914484a119f673cb\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"d36701de641c44b6\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"c12af04359689e51\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"0d00075823e47596\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"7e22d6800c7ed38f\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"db7aef8d058a9937\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"f322555c902032e8\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"aca4e06a8f435131\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"adfb258c3afae5a8\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"db76cfdea19c7e69\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"98ea6694fae7e2fc\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"8bf4146feb010ced\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"61af9411a1e88449\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"11cab45e1b8106a5\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"2a2ac87e261f089e\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"39aae71e368cff06\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"0f76784ba1a48869\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"72c6d34f3bd001c3\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"ee933331d8949a85\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"e835d9d79b2168c0\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"5ef0392df0f05e60\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"d191a19e45a68a28\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"d00776319274e5bc\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"cc0beffc39499545\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"40ec2da03400a149\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"3fa809896f38f89b\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"33b5544d3570cb37\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"98442fb3cd4151a5\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"ff512117f47cbf1a\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"402efdccb1c73659\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"7a544594fd89965d\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"c76031a9114ec8d1\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"2f73e268a65ce4cc\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"4200eb178ba164f9\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"f80ddae256303f9d\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"cc02114eac6b0a0f\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"bc521c792ad36f3e\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"5930a0898dd8ffca\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"7a0397d570945036\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"69692de56b33d74a\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"21de98e693a59719\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"57fd5614fac6e2e7\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"96bc0cff1e4c4e25\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"e4edbf911219489a\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"82c1c37d4e9463a3\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"bd48927825a2863d\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"825be9cfec53ee7e\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"a280ee78221a0cdb\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"df43ebc1358d56d8\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"e34ea54450e0a5f0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"5c00c02c8052db9b\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"1b2d31128aad4f9a\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"92e6d982e608e94c\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"1698c7b1841c1699\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"b6ba8f8269df685a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"27fedde189c4619f\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"b708d7964ccf5512\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"a11ed9716f04f496\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"7656360402100e5f\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ff7e2a6840d574c5\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"b01a3be02086ee24\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"6d1fabc02487f1c2\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"4ca269332bfb0755\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"f79c3df01b295c2e\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"40e9821d8539c9d0\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"09f74940fb237674\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"3b979935fe080902\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"80295c98df6b67ae\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"ea4587fe43f93edf\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"fbc7ee8fee4ea927\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"4360fce5e3e137bc\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"6f365132b0221e28\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"c031243deafce33d\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"a78a1472354d605c\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"90af8776b68ab078\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"1164db37e782c7e1\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"8c2f52c86151409c\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"102439d2c8e6d744\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"48e98ccec7c3576f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"37564efa8e76313b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"e0ccf1270308338f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"d3547eff771e440d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"5c55095e98650c16\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"5776924a2da20547\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"771f6e22e2306d35\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"85c4177926002339\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"6826838f6e93201f\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"3980a9c109acb709\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"1c6c053a1ef8f393\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"4058a05921b82d58\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b527e8f27760ae09\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"c9a25508ac5dd0c0\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"3501098bcbb11f5f\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"9a2d7335ed76f326\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"d2d6dec3a79c09b6\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"ea3f1d6be0f80c41\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"1c61362103fbe256\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"83aaac537318df4f\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"84ff2349492dd61b\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"1aea0d40de688e7b\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"d79a2ff38855d9ad\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"43ac620f4288525c\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"e4efa400be133f0a\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"9ed43804c038cf13\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"933c37080f41b1e1\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"c690ef0fe37644ac\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"fe649f340a1936fd\",\"/knowledge-medium/src/plugins/tables/index.js\":\"c6dccab4ddcbbafb\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"d018bd426eaec3eb\",\"/knowledge-medium/src/plugins/tables/model.js\":\"2667c2390dbcd1cd\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"b8a478545f678b0a\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"14b1533dd1960f01\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"7a92b314ad3e0b36\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"25f8738318f697cf\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"25461b3a3dca7526\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"c77076086f73350e\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"c9c259121cd95af6\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"bf3402f404e00d7d\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"8c56fd881c8e6e9a\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"23f312c90f3201c5\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"c025d26fbf17565c\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"be4fd75dcd662b47\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"57666a85263a953e\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"97196f208add074f\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"c128379582f39c0e\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"35ba7ee75a80a781\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"9363ab30f54070b8\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"e2db224ce7ff7fdf\",\"/knowledge-medium/src/plugins/todo/index.js\":\"3c5f4f99366c55b6\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"0c5c250454263ed9\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"061875a7c3f6f1bc\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"30457db3d83b34b3\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"ac3bd25cd9a2286e\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"0ca75513c876ded7\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"363bbbbade0c580d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"5567755008fba684\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"886ccded63f7c818\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"cbf63134e688ce92\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"94fa22f65f99c7a8\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"826a86ba9915a414\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"e7b0be147480a8a9\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"047c72108daee2ea\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"e18a89f84dfe59a2\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"81ba35e9d0ca92d2\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"c0e1dd4e5673eac8\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"68eb881a81ca6bcb\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"9b4d659aa28c1c4b\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"9a3e6a2c4500c188\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"fcbb3cb2550bf122\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"606e18d908ab45ca\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"6894fb4e9fec0ff0\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"78d983bbcb8537fd\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"805f37ea8c84cd46\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"e149e6a05327654b\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"480aa8fd905ffe5e\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"c035f61a442b5313\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"77fd07524015813f\",\"/knowledge-medium/src/registerServiceWorker.js\":\"e7ba898115a334b6\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"0f714f474bb63374\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"90545451e7e1be0d\",\"/knowledge-medium/src/services/authStorage.js\":\"fd438f789ad7a8cb\",\"/knowledge-medium/src/services/powersync.js\":\"bdd4ad1c1e11a616\",\"/knowledge-medium/src/services/supabase.js\":\"61ca5bcd2d417804\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"260f7abb8f00dfce\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"67079cc906537eba\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"41d2577c4e2d069c\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"9fd7dcb63bc67eda\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"ee20d43eec0c9894\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"66bde40e60b9cdd9\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"a72dc8ce5810e247\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"8119e5cb1421d3ad\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"fcf604efee228d06\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"5f95559fc00decb6\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"52b01208451f917d\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"1e6338fdeebf2ecf\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"51dbcb95b81cbb25\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"c07f0fef0ac83e90\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"ec12acb50c7d8f8a\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"8c3c2bf1d0029c03\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"5fab91eb8ecdb406\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"0b45ed0dc705f627\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"742fc8e58576cb41\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"4e1f68c64425e22c\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"2eefe0f6f0d6e7ba\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"8027dc06e74b4363\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"3d339cc384056f36\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"b01658b384f7dc6c\",\"/knowledge-medium/src/shortcuts/types.js\":\"608b7610533f32a2\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"599edda12b26efc9\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"183e02cffbd1f54a\",\"/knowledge-medium/src/shortcuts/utils.js\":\"69fbbfcb77d2412d\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"584d6d1338ad24a7\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"6894311bf0294879\",\"/knowledge-medium/src/sync/byteTransform.js\":\"f3eb8c8a141980be\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"4a27e61b170da09a\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"dbaa1ae0cc7b9e69\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"0d839c9d9cb42fc4\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"e40ef6b0799d7abb\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"4a51bab0d7f9b5fb\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"443d9d67834a74e9\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"159105a4bc8eb706\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e89d16433428f9e8\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"e292376703b572f9\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"205592d191cf1e0a\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"c336d073af4dec48\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"e625c2f23517db4b\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"c33ac79efdcaf511\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b5bd27acaf8053a0\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"331346ff20157b34\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"27554f49cd759348\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"4f39bc0d8718a679\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"b3cc26f40c79391e\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"0419ed6629360c32\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"528cd5770ac00d62\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"58509e2c27a771c2\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"6b5b825e71636a5f\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"bb7086460fa3cf32\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"8d4f844b4e035495\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"6010a981bf2f1293\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"562100d936f02bc7\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"b92c4715d784b470\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"72a580fa6f14fe1b\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"db0cd801f57e3f0a\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"9bc1362575f65ad0\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"3ba77b3b88a3f3aa\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"a8bf53cb214f06ba\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"d4ccef0c166fbaba\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"d920477a34e3f8b7\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"8cff0a2642763dea\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"84f9a8d789e1a61e\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"727a9107ceaf4096\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"3d87073e688e1d38\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"b441ad000b805650\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"431203b9319d7b85\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"2aeae1b6a503e67b\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"339a6fc45f0451f5\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"1a21f10e61f0f285\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"7ded03b111335ea1\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"aa98ef808a099d3c\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"4f81ca445106f85a\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"eedb168e5673450e\",\"/knowledge-medium/src/sync/transform.js\":\"0464c828013e53dc\",\"/knowledge-medium/src/themeBootDefaults.js\":\"4b48c43e186e47b0\",\"/knowledge-medium/src/types.js\":\"0d7bf5cb433d56c8\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"3ad3e23b14b1c298\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"faf5eec269aee59e\",\"/knowledge-medium/src/utils/array.js\":\"a65574e7c8e78507\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"ec8c3c383009b77a\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"2ca93df36d1d83f2\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"dfdd79f35ef66367\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"b7489c904373c764\",\"/knowledge-medium/src/utils/callbackSet.js\":\"9de3ad697575bf2e\",\"/knowledge-medium/src/utils/clientId.js\":\"3959632479ac9243\",\"/knowledge-medium/src/utils/codemirror.js\":\"acbca30155af216d\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"d1dc7831c719a550\",\"/knowledge-medium/src/utils/copy.js\":\"d31273ef80d66ab2\",\"/knowledge-medium/src/utils/crc32.js\":\"e30066672c840495\",\"/knowledge-medium/src/utils/dailyPage.js\":\"67de04132bf6d9f7\",\"/knowledge-medium/src/utils/dbForensics.js\":\"76a3c838c47e43dc\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"314bb479a9440903\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"7850ee594abf9794\",\"/knowledge-medium/src/utils/dialogs.js\":\"7e910869d28922fd\",\"/knowledge-medium/src/utils/dom.js\":\"2d96c24a8a43a1bf\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"3b8f52a98b289bf5\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"a84c9bab8e98b5ef\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"6d1ebb878d52c67f\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"23c6d04d1b699076\",\"/knowledge-medium/src/utils/flipSlide.js\":\"103453867ecce192\",\"/knowledge-medium/src/utils/fnv1a.js\":\"1b0a33b3cbbab6a3\",\"/knowledge-medium/src/utils/formatBytes.js\":\"fe27a83a657aca09\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"2418a04368a555a1\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"f4cdead15754cff5\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"b49f3081be6688de\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"a25ee696dfbbb381\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"714968b3511c024e\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"0e08a0ec1868935e\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"fcb356a1125ba5fc\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"f39ce6b35419b6cf\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"8bea4a8aad4be3d3\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"dff648a5d589abea\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"44904c9f6528759a\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"288a56abc7669f5c\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"201e626ac403bfd7\",\"/knowledge-medium/src/utils/markdownParser.js\":\"78449efa17b2664b\",\"/knowledge-medium/src/utils/memoize.js\":\"b1b7b5741cd695ed\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"c6c80bff5bf6eb26\",\"/knowledge-medium/src/utils/nameList.js\":\"9e92eab22d69c315\",\"/knowledge-medium/src/utils/navigation.js\":\"6f075ee136bec151\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"5c0df1f5a4c7c27c\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"2874a8ac2f89e8df\",\"/knowledge-medium/src/utils/panelClearance.js\":\"4b6d5e175f6838c2\",\"/knowledge-medium/src/utils/panelHistory.js\":\"e8a3f67fe4350ff6\",\"/knowledge-medium/src/utils/panelLanes.js\":\"deb70f65442fb414\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"bd53e299e6493a71\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"cb6569d0b26843fc\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"39544ffcb6677479\",\"/knowledge-medium/src/utils/platform.js\":\"a3386b54338605d5\",\"/knowledge-medium/src/utils/pluralize.js\":\"d9f178672777d00d\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"af59494464ae915b\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"d521a7a01307694d\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"cae9e31eaad4d312\",\"/knowledge-medium/src/utils/react.js\":\"c3463d649d7c7cb1\",\"/knowledge-medium/src/utils/relativeDate.js\":\"7c16bdf394bafade\",\"/knowledge-medium/src/utils/relativeTime.js\":\"8c5e103e0c614e41\",\"/knowledge-medium/src/utils/renderScope.js\":\"c3af364d77384829\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"e946122b53aeb714\",\"/knowledge-medium/src/utils/routing.js\":\"38ff5e0d52a67bf7\",\"/knowledge-medium/src/utils/safeMode.js\":\"ef23685a24f3410d\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"28e120eeac6141af\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"81a58be401641f4f\",\"/knowledge-medium/src/utils/selection.js\":\"bf7e7e2b189c015a\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"079d807532a02942\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"3a44004f5823dd41\",\"/knowledge-medium/src/utils/state.js\":\"f3fa5f8cb9f76829\",\"/knowledge-medium/src/utils/string.js\":\"80506f936487d71a\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"baeaea0dda267461\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"5c3e857cebbe767c\",\"/knowledge-medium/src/utils/toast.js\":\"591a67db04aee174\",\"/knowledge-medium/src/utils/toggleStore.js\":\"7c0cc63ca2e69001\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"623196e3310a379a\",\"/knowledge-medium/src/utils/userActivity.js\":\"2dd69255b62060ce\",\"/knowledge-medium/src/utils/viewTransition.js\":\"651cdd9f576f3b35\",\"/knowledge-medium/src/utils/viewport.js\":\"16b014d746d49f2c\",\"/knowledge-medium/src/utils/webLock.js\":\"e5615b2e011f8daa\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"74de8e719eeb0c59\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"e14f58977f304fcd\",\"/knowledge-medium/src/utils/zipArchive.js\":\"71e7d9b6c7e2d24c\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"74dd7ae4976a114a\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"c040c7ce8fa2e01f\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"55bde10ec50f736f\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"55e679d92534789e\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"72a819a45722324d\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"fb266d533c30c6c2\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"e0684d67cb730399\",\"/knowledge-medium/src/vendor/react-dom.js\":\"0ae9f6c2e334f4c0\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"c705b324b2a33cb4\",\"/knowledge-medium/src/vendor/react.js\":\"11046891fdf14d1e\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "6dd8d879e565-3ba3c3f8",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"b1897171d06c9e5c\",\"/knowledge-medium/index.html\":\"b1897171d06c9e5c\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DbcDyAOw.js\":\"b6055e59f38c6d5f\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"52ab239430f2025a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-B7b9Z3R6.js\":\"35aeabf3ee8f7548\",\"/knowledge-medium/chunks/FacadeVFS-BaQYaG76.js\":\"774a92dd72278cf0\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BiL0KAzk.js\":\"9e30615d06d2ad5c\",\"/knowledge-medium/chunks/MemoryVFS-BKupmNVR.js\":\"dc8430bcefb55e19\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Bxx_SLvW.js\":\"d84dccb955424b67\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BLnq9G23.js\":\"11604cb9de93be3b\",\"/knowledge-medium/chunks/Preview-BgOsBY0V.js\":\"1c5f1079a48b72aa\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DT0s2Gyk.js\":\"7ff12e9c14b8cf70\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-Clazcdsy.js\":\"3a2be086cd9e519c\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-C9-bAlaz.js\":\"94d926ae9c04cfc4\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-B-5Gpoqv.js\":\"77475779a24bd2c1\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-5OhoiGra.js\":\"b9e2d3ac6b723297\",\"/knowledge-medium/chunks/react-B8wz81wx.js\":\"97969244e164b832\",\"/knowledge-medium/chunks/react-BNN7FiWs.js\":\"e71ad2bc66059782\",\"/knowledge-medium/chunks/react-Cv0GOvf6.js\":\"6cca1b1b243318f2\",\"/knowledge-medium/chunks/react-DVc3xwFY.js\":\"ae188811b63d0295\",\"/knowledge-medium/chunks/react-DxytnJCZ.js\":\"a956bdc5d43c3ef3\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-D704IlVz.js\":\"6e386d4a57a86e3a\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CTyUTAV_.js\":\"8a45a6c7870598f4\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DorOWNmA.js\":\"09b5fea7bbe6d7ce\",\"/knowledge-medium/chunks/react-dvBeliMb.js\":\"87aeb9ea5fdb096a\",\"/knowledge-medium/chunks/react-pToGTKFr.js\":\"e8964bacad244358\",\"/knowledge-medium/chunks/server.browser-D9iQF_Uq.js\":\"45309893a33568f3\",\"/knowledge-medium/chunks/textarea-CLfAz83Y.js\":\"d5e5460da094b1a7\",\"/knowledge-medium/chunks/ui-xGPC3xOy.js\":\"614a231d7e2a7967\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"3e94ba1bbed7f617\",\"/knowledge-medium/src/appUpdate.js\":\"d0471a82f61ee08e\",\"/knowledge-medium/src/appVersion.js\":\"e78f6cdc295e9faf\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"1ba4470cdb5e2c9d\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"3928fa8420502bcd\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"5bcecb6d2437554f\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"0f2166e83a33a444\",\"/knowledge-medium/src/components/BlockComponent.js\":\"42f84281b6ce6981\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"3e9063f0957c0368\",\"/knowledge-medium/src/components/BlockEditor.js\":\"1f2cc9f111cc1afd\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"893286fec2a9d00c\",\"/knowledge-medium/src/components/BlockProperties.js\":\"07e7535cd8ae233f\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"f88740f86c530166\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"9f95a2ca5ff7eccb\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"87b38bed77b10172\",\"/knowledge-medium/src/components/DividerHandle.js\":\"dc1fe6b3bc842034\",\"/knowledge-medium/src/components/DraftEditor.js\":\"4c80bc78b4bcf259\",\"/knowledge-medium/src/components/GutterPill.js\":\"93722743dc8a70da\",\"/knowledge-medium/src/components/Header.js\":\"3a5dfd689de630f6\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"d141f34ecf02345b\",\"/knowledge-medium/src/components/Login.js\":\"4a491fe8f8ec1028\",\"/knowledge-medium/src/components/SourceReview.js\":\"2e5c03b643866225\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"f3b53bbd6cac89ce\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"2c60223edb3846fb\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"e6a5e57c42f54da4\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"83d069fdcdb60d14\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"bd29af7655ac15c8\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"4be4c1c7f9bcafac\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"0cc211c635bbddf3\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"23bbaf0eecb04881\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"2cf126d4d21d69e8\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"0e6ef396a9ae1282\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"f411f8f4d4918825\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"8d37d3e6216a260c\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"b5ef69a4fb55eb02\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"cfe4addfb431aae7\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"f0c182c0985d0d0d\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"b2885a989bdbd142\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"b813b6370382e1c4\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"20a4282fedb05934\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"834f94a46981b860\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"228db3afa6b2857d\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"834fd14e9e10ff75\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"014764ae3eaad9d9\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"52146e47ee28e164\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"5e753d6f7e0bba62\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"dd500eb27d1ae58b\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"96623359be6f56da\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"e344ce8913924f23\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"6d5632f265f8e3d3\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"fcb49e74e5766d68\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"8d6ae2d42e4e26e8\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"a20394177b63acfe\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"15247911c649854b\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"4dce1bddd31ea7e1\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"6fe92d547c8f0d4b\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"8580f3528c37ad25\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"609c62b6b94f47f5\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"7a0a7b5819c0647e\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"f73c5937f33e06c5\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"33507ab88643e06b\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"dcf8e6f5a45afe06\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"91403449e927b084\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"48a9559b6c0b9e15\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"7a733056f9123c26\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"67e4bc4ee1b33aa3\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"d57c38cad6fdb7bc\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"2b14292d3367ddc5\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"3732aa5e0dc7b059\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"e5ad2361778ef81e\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"f96f16b19bb3920c\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"33da26d25fd7de4f\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"0acafdf8759ceeb4\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"566ff8ac9b3346a0\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"6ec5e6d040a269f4\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"561671706ecf6a36\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"d3eef71824b339d2\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"d30c06c2e51b686f\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"2f443230c3e96056\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"69ce61e307c8c0c6\",\"/knowledge-medium/src/components/ui/button.js\":\"8b1c0e7401cd0cfe\",\"/knowledge-medium/src/components/ui/card.js\":\"cb270e5fbbdd173d\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"bb37ec1d8ab53b94\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"7ddbb045bd020688\",\"/knowledge-medium/src/components/ui/command.js\":\"440244c0cc5c1636\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"b5355e8a2b87e16d\",\"/knowledge-medium/src/components/ui/dialog.js\":\"1601baf5f9c01ae5\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"639dce70ccab35ef\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"c4254eafe6fba187\",\"/knowledge-medium/src/components/ui/index.js\":\"35aee78a7619e5d6\",\"/knowledge-medium/src/components/ui/input.js\":\"70fe0abe67eab56c\",\"/knowledge-medium/src/components/ui/kbd.js\":\"8cbb5d23530cb602\",\"/knowledge-medium/src/components/ui/label.js\":\"432e9ace921db1e2\",\"/knowledge-medium/src/components/ui/textarea.js\":\"c0357944b0ccf53a\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"75e3000da4eebec4\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"eb7c3e4192e73b93\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"0c8c1b9729a44c61\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"5649be43bc381df9\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"9caaf8c09a19bfee\",\"/knowledge-medium/src/components/util/error.js\":\"ef087fdc95b32fe8\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"4bf0bb1dcc02d727\",\"/knowledge-medium/src/components/util/suspense.js\":\"b72de3822d0e9720\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"0249be1f75851646\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"5c38183baa37c9ea\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"1110701be496d91e\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"55fb5971da2e3ad1\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"9fc77dcecff6d591\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f8ea1dcad319263c\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"665d41c800f1f693\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"6bb6f58a894325c8\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"4683cc2129bd66cd\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"5075b99e2a0a2bf5\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"f459ef7c8aaad939\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"c114dec1f03cb3bb\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"7a2a9ce70f0711bd\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"6300727c9daece45\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"e6129c590370faf0\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"2db254ba57f51867\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"d646f05a29bbffbc\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"dc16ebc159c64e1f\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"8b6ab75780719589\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"2cb24e1d3598bcae\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"91c8a9b3e6e09b00\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"ba7d34223712e3f2\",\"/knowledge-medium/src/context/block.js\":\"c7a7f7503fff22d4\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"a68cefe70f1cc8ee\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"d7275e4882f5682a\",\"/knowledge-medium/src/context/repo.js\":\"b90f72d8dc3da3b5\",\"/knowledge-medium/src/data/aliasClaim.js\":\"795df5f33884f330\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"7a1c56c1159cfbb6\",\"/knowledge-medium/src/data/api/blockData.js\":\"2902af9d3f038e28\",\"/knowledge-medium/src/data/api/blockType.js\":\"1910f594fa90fddd\",\"/knowledge-medium/src/data/api/changeScope.js\":\"b831f60116279036\",\"/knowledge-medium/src/data/api/codecs.js\":\"6c9a00b5eb4da386\",\"/knowledge-medium/src/data/api/derivedData.js\":\"36fe653c4e7e5953\",\"/knowledge-medium/src/data/api/errors.js\":\"1e6ce8eaa64047f1\",\"/knowledge-medium/src/data/api/events.js\":\"c2c83d1204a7b59c\",\"/knowledge-medium/src/data/api/handle.js\":\"7d0909713970c1d0\",\"/knowledge-medium/src/data/api/index.js\":\"2c8f93056b5ece72\",\"/knowledge-medium/src/data/api/mutator.js\":\"2df8102840d5253d\",\"/knowledge-medium/src/data/api/processor.js\":\"e3d95566c09ec179\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"4d1d5c2eacdcd2be\",\"/knowledge-medium/src/data/api/query.js\":\"fdb7835f1cbd6c41\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"4c327f8a0f9c5a8c\",\"/knowledge-medium/src/data/api/schema.js\":\"7d0909713970c1d0\",\"/knowledge-medium/src/data/api/tx.js\":\"7d0909713970c1d0\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"abfcd2c2ed53a6ac\",\"/knowledge-medium/src/data/api/user.js\":\"7a10910f218d85fe\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"01b960fd5558802a\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"9520e0e8e889bece\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"8a002fe3e3c0b21d\",\"/knowledge-medium/src/data/block.js\":\"95cfc769aef5d3d3\",\"/knowledge-medium/src/data/blockCache.js\":\"e5d317a007d527fa\",\"/knowledge-medium/src/data/blockId.js\":\"60485d5d5ee50f0a\",\"/knowledge-medium/src/data/blockLiveness.js\":\"327feb3d1039cdd8\",\"/knowledge-medium/src/data/blockMerge.js\":\"d17191289c2d784d\",\"/knowledge-medium/src/data/blockSchema.js\":\"c28b71b45b900b95\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"715bd38c2123c838\",\"/knowledge-medium/src/data/blockTypes.js\":\"4bc168cc6d1ea6f8\",\"/knowledge-medium/src/data/childrenView.js\":\"43068cbe818106ab\",\"/knowledge-medium/src/data/clientContext.js\":\"2bceb9455a7f5746\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"7fbe844cec4fee93\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"dd9c1108dcb7482e\",\"/knowledge-medium/src/data/derivedIds.js\":\"49c72b250cfabd0c\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"dcd6d4e2861a6b09\",\"/knowledge-medium/src/data/facetBridge.js\":\"7e161d2d23e232de\",\"/knowledge-medium/src/data/facets.js\":\"040b6e19954e9c6e\",\"/knowledge-medium/src/data/globalState.js\":\"838487913708831c\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"716706ade14272d2\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"bd64674e8963956a\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"641c4950fdaae4a4\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"18408adf0061ca67\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"d612c8ad5cac8e9d\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"2e65adc20f909a51\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"d94e1acdfd6b1bb1\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"74caff20c8517f9f\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"959641203e186f71\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"d78589e5f069c31a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"6b37f743085c06e4\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"7682187456c2d1a2\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"25a334939917a199\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"d1f78252f3dc3f58\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"d1a2031118c9c1e0\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"7a54120185c7255a\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"ae1720a830099186\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"3e082b546d9ef9fe\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"5e53cdc4bc25dba9\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"73abde21190bb30c\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"748795d78c07c61e\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"86be87d0da696799\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"aae24239efec7b1e\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"e7f27c906b849b56\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"d9aa9e71eca5490f\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"42348bf74fb49377\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"e0c714a37e5f3f09\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"5bef2efa5d542ab1\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"48e9ed1b828410a3\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"004a3fbcdd842a8e\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"48e3a52ded1a7d4d\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"cde68ca7b032d301\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"de607550639c3387\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"00888cd8b90186d0\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"19e7a47a3a5def9b\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"d3046c65304ce470\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c29f7ccaf52a4461\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"3f7d534f094ef2d6\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"59d1d5bba9ad2697\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"a21d3f13d2534c45\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"9b57a1fca58614e9\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"801b792c38b5d9cc\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"e2b8cd3e9aa79fe9\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"9f7e78abadc9bd4e\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"bc29e40cec0a63c3\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"d9d5a9f258312ec2\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"2b35580155bcd97d\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"c947a0f7aa45d814\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"6029b90a63ca947f\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"6eb09142df75c6eb\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"b8f96bd6c6b7b7a1\",\"/knowledge-medium/src/data/invalidation.js\":\"76a0632541d4e449\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"00dcedbdb20f7c17\",\"/knowledge-medium/src/data/kernelPage.js\":\"9492336cc719db36\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"ac0dec509fabbd90\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"d1b527c947e0ccfd\",\"/knowledge-medium/src/data/localDbStorage.js\":\"48d5862f994b572c\",\"/knowledge-medium/src/data/localDbVfs.js\":\"4994a804013bca33\",\"/knowledge-medium/src/data/localSchema.js\":\"553f3240b580a5d3\",\"/knowledge-medium/src/data/maintenance.js\":\"8be73a10ee29ede9\",\"/knowledge-medium/src/data/mergeProperties.js\":\"d66e96f06b7c9ab7\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"9b558753ab5649d3\",\"/knowledge-medium/src/data/migrationsPage.js\":\"a6fb64a5cf32718d\",\"/knowledge-medium/src/data/mutators.js\":\"24fc765a0a57dc3e\",\"/knowledge-medium/src/data/orderKey.js\":\"f9ec4593e5ba2034\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"780a26f5695acda4\",\"/knowledge-medium/src/data/outlineSurface.js\":\"b547b271eb420c9a\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"52feb770ce82c044\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"de37f1f75cf6d125\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"47b9dc4085dbcf3e\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"44a64a1f644c5835\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"fff139f834473a9b\",\"/knowledge-medium/src/data/properties.js\":\"079cbc5fbed673f2\",\"/knowledge-medium/src/data/propertiesPage.js\":\"f745a2a433e526aa\",\"/knowledge-medium/src/data/propertyChildren.js\":\"e01048b0c8073b90\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"c30ff02a12d8b8c1\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"60f9d86cf159329e\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"eacae00d08bf5d9b\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"95bca7725a709447\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"4f23c054ae011110\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"6e5b11f850d2e927\",\"/knowledge-medium/src/data/propertySeeds.js\":\"394890621ba2b36b\",\"/knowledge-medium/src/data/recentsPage.js\":\"2afb36788b256378\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"f24cd5e0aeedaa45\",\"/knowledge-medium/src/data/referenceBlock.js\":\"2d5a78a43ab0c895\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"b104cc2e69e2a531\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"21167742ad946e9d\",\"/knowledge-medium/src/data/repo.js\":\"9bc318b0389f2043\",\"/knowledge-medium/src/data/repoProvider.js\":\"54602fd94d92491d\",\"/knowledge-medium/src/data/rowProperty.js\":\"e9876f9f7fd03d14\",\"/knowledge-medium/src/data/searchFilter.js\":\"15a5a3f64deb9d39\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"906cc72fbc4bb958\",\"/knowledge-medium/src/data/stateBlocks.js\":\"3b5c3b7a9644af84\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"19ba150f20bd25b8\",\"/knowledge-medium/src/data/structuralInsert.js\":\"31a9106af3fed376\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"5156c91795e38c20\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"e6f89f2239983949\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"d0d2724bad71c93d\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"c7dc37f4b5975e6d\",\"/knowledge-medium/src/data/targets.js\":\"b0e69ccd66cee1ba\",\"/knowledge-medium/src/data/typeColors.js\":\"b7789caa479adb92\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"39b06c199dfefff1\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"aa591a0d5a55ffac\",\"/knowledge-medium/src/data/typeExtraction.js\":\"2b7588206c54d68b\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"ddbb5b5097caa9e9\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"e920430ae4fe1f3c\",\"/knowledge-medium/src/data/typeSeeds.js\":\"37d76f3c48c0f548\",\"/knowledge-medium/src/data/typeTagger.js\":\"107f4123cac0980f\",\"/knowledge-medium/src/data/typedRecords.js\":\"7acf03596ba38786\",\"/knowledge-medium/src/data/typesPage.js\":\"c2fca3b4e65e1ffd\",\"/knowledge-medium/src/data/userPrefs.js\":\"9edca3e5a3c3bbef\",\"/knowledge-medium/src/data/userSchemasService.js\":\"c852d7659d1dae14\",\"/knowledge-medium/src/data/userTypesService.js\":\"472c77df5de00810\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"cd1483456e821be3\",\"/knowledge-medium/src/data/visibleChildren.js\":\"177466e4083d66db\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"aa053854e9f75841\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"aebfb7939d1f4475\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"75948bdc6a743cf2\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"9e73a6ce00c418e3\",\"/knowledge-medium/src/data/workspaces.js\":\"634475ad80779d70\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"4ad0469ea1536c14\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"19ef51945bf47ebc\",\"/knowledge-medium/src/editor/atTrigger.js\":\"08d4fea6920bf314\",\"/knowledge-medium/src/editor/autocomplete.js\":\"904b8d06123f18a2\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"8582feeee64d8cba\",\"/knowledge-medium/src/editor/contentFlush.js\":\"93ea0414e6355fce\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"54ffae59d0771e5f\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"954989e4c015545f\",\"/knowledge-medium/src/editor/insertImage.js\":\"4792bfef64b847b4\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"14b5a6ff1ddab4a8\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"df13de7501824dd0\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"9c4f0b8969ae190e\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"ecd540be0ce60c57\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"30781d468ef8b081\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"4ece498b04129c53\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"0c272811796f54fb\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"4e767c22d84ed86d\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"b4e34c9feb697e33\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"0f0925f2c96da299\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"aff05ec5d7074a9a\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"8ca9ec4a6176dcff\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"1fdf167b544288ed\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"dc0dc83f0cc63c06\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"db6e38b267bc6d63\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"b0677fd0143851e9\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"2ba2f169791fd797\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"ac9d325ddc8af717\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"3ca728921daad00d\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"8a0a6d6225af428a\",\"/knowledge-medium/src/extensions/core.js\":\"6e355dee77bfc231\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"f8e3d7207d2fac43\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"c0b172878520ace5\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"250e7e86ddc87972\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"ac37466083dd4b6a\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"67f2990ed2fabe58\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"6a88f47be360496a\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"7a131817ebbf0862\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"eb884611f8a98534\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"7871f383d0abbcc8\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"47b62460ed511c15\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"18df740ba41ef04b\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"f2835d8293d6e501\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"b66ebb6233034e47\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"6ffeca9d99919a67\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"560390c972382469\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"27e6fee96fa66984\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"d1c35f99510fd49f\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"cb841854eef2b95e\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"cb2cb58ae97a2137\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"6d46eed4c3aa28bf\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"17dbeb805f437763\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"8294069e89ec7f82\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"4b95f07423960c7d\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"4adc63d8a2f3834d\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"f6dd3e83c47b3c23\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"2e357f983e578548\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"4dc5d4055126ef21\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"44c5afc2804a7f05\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"4bd9c52ed65543c0\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"ca5d8bb1fe431f36\",\"/knowledge-medium/src/facets/facet.js\":\"2e35e7e076ccbef8\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"ccd4e5bafbb7724b\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"6a3db38aae521594\",\"/knowledge-medium/src/facets/togglable.js\":\"b0fd277a0d10f846\",\"/knowledge-medium/src/facets/variantFacet.js\":\"82047fc575d77416\",\"/knowledge-medium/src/facets/verbFacet.js\":\"56cfad321f563daf\",\"/knowledge-medium/src/hooks/block.js\":\"d5fdb3f2d6b0a36a\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"a5a2f6925b96848c\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"e6d66a34adba0fb1\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"c606631665860d8c\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"09c58ca0da3d6a77\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"598c7668a80d0120\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"cd42b1331070e4b6\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"a7fd9c9121f8ebed\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"e37cc2b50483b1a8\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"5d9308940acca936\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"c1024c9f235a8866\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"cec9d64b0253cb6b\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"9936c5c02ee6f6aa\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"90115ec25d125836\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"ceb1a9d7ecec2689\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"5680250f633f5e69\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"208282fee1f5d0f7\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"318c1f020ff9e13c\",\"/knowledge-medium/src/lib/utils.js\":\"6b82469c5e856f58\",\"/knowledge-medium/src/main.js\":\"b46930176b73fc74\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"e3e6886febd66d44\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"019597cb8c56f06e\",\"/knowledge-medium/src/markdown/context.js\":\"578cae3eaa9f869f\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"f298c305d6a56c97\",\"/knowledge-medium/src/markdown/extensions.js\":\"fa5c7ad74d738ef4\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"1c958ffa34469bf0\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"56f2b9d0014b52a4\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"1cfee6d2d3f08af7\",\"/knowledge-medium/src/minimal-editor.js\":\"34fc201ebcc8823a\",\"/knowledge-medium/src/paste/armedCut.js\":\"dec6ac3346be256c\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"20f5000b8d7fe828\",\"/knowledge-medium/src/paste/clipboard.js\":\"59eb430afc4a9122\",\"/knowledge-medium/src/paste/decision.js\":\"7bdaad232a084d23\",\"/knowledge-medium/src/paste/operations.js\":\"03b245d6066a995d\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"5b60b1fed369c57e\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"6200fbea7845b416\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"2020411a85b8aeab\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"b62feb3e484d6423\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"2e890982b0e846e2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f988bc85bebbe54b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"45603b4bb02fd27d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"d9c0d0d0ca391090\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"9454ee703e476d9b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c5b68be8df5bc44a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"18eabcc404a95c25\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"ff4455481d824b35\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cfc654fe0c4cf77a\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5dd2f8739814054c\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"a122a3b5222a9851\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d36827030147be1e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"061a86743dc7c29d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"25b263099d06cf4d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"59e97f38ffb92cfe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"fb174e93a6874cc3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"8bc1c1407ef43c1c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"cd3923a995df995e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"1b9e672ebe0f5384\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"d497517ca46608b6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"2dbc9944539265c1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"53497157f214e46d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"a8ada5b25915ca77\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"da19f66ce4e2be54\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"bf26bd7708a714b0\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"185d89ff4e20af61\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"13a95d721a411cb6\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"e6be35797c509561\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"c2ea7a47d429cb5f\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"a71842f184ca49d2\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"73aad765b31b9184\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"61b7b57855702b36\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"4a67807d084f5a7a\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"64b4b6463de4c628\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d13ab5e47f6045e2\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"9fdd556a7f002b7a\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"ae3d9618a839bb3f\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"ba22578b5609fcd6\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"67c0a118ea44a7f3\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"526418c21481e8b7\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"91e8d014fb2320e7\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ebd37b2e0c54446d\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"4b9153c6acf9a5bf\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"256a71af0440a5db\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"03b4de209296e1de\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"7d81394b97c6cb08\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"5426838905e8d938\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"57a54487e4eaa572\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"14f3f3f431980df1\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"c85766463b3a5ed3\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"7f0fde6b106d65e1\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"26171246cad3b04d\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"1ed36a1965d5f0d9\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"c2f0db829ebcc76f\",\"/knowledge-medium/src/plugins/alias/index.js\":\"26e6083ad03896ad\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"4d22a21a0102d965\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"4499fcb4737a3e92\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"547207024fe73658\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"2528e89ec50a585a\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"4d01d5a993a1c7c3\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"a4b352c96dc89f4b\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"69b3eb5fe2f05470\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"f0f8057459d4aa96\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"dfa6c2b963df234b\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"8459cee506ded93e\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"1fe7151111b5b452\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"04448da00b32ae66\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"c38d0cbf8addd464\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"f517e8b2d5d80927\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"2f6365e2e165cac0\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"fb68ab70eb6eaf29\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"d71e50102c7236ea\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"75ae5097f3877727\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"d7405a01330001c1\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"e92675059cacedd5\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"03e8dc17734d0546\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"c0d2ec8f0ad3719f\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"4cb195f6c3893fad\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"4bde053fa7b47f37\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"806031f23deb1329\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"4e9cf3896e511d1b\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"a7c5fd930614b88a\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"602d12c3fb01d357\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"89e49e0b58b8bb36\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"7edaca707ad5818a\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"261c2bef32a829df\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"9c5600c240623bc3\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"c7009dc6d50b80b9\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"a3a368a239de0266\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"9317037f9c245d7e\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"1f675e4bf4108703\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"8d9677668869cedb\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"c1c2f3ba9009c433\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"357cae2527cdb7aa\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"ae44a0e5a6cc3353\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"e010bcd78667491d\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"d943c45cffb6f75c\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"22a0744afb5f1bac\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"03adca66d7f0a887\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"218378ee7f77adfc\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"8e36129620044899\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"556caceb9f2ed649\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"5645afab4407b42b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"9fc8618c61ce29d5\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"9dbb71ddeec3edc2\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"ac7ce3726950ecbe\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"cb5a95fcced91c48\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"b409dd75be7df463\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"be3f2b5beb3a35c6\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"9849742437fafa57\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"41ba4e877bc62436\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"82a266785ded5e1c\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"93ddbaf5dfea9a8e\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"6f390daae9925bd4\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a8a1b3dfc47243c7\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"0be3f3c275b5a14e\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"01e7493e54333eba\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"6bff2d2296b8294d\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"558847a03efdbf43\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"6dc689da010f7df7\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"2c32003a328d1066\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"b478a8052c056480\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"c684b8059228b966\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"979f515f2c0e915a\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"2092abf6a6f6cab7\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"ea4ffb0e4efc3b4e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"9d2b7dc052756a09\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"7f54f7b0618cb328\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"1de0ab354b0a9ca7\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"29de61699d8fbb98\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"2f75057d721b9684\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"03288fac91f55b04\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"22964bf200fe6efb\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"624d1dfd708351d1\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"fc2b5b7b5746bfb9\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"3847d6bf073d01c8\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"1e41a07fed941f3d\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"a269f680e35f0d66\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"8cf7cd346786dcb1\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"769d4f8567916a45\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"10646f7ca42e1b7a\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7f3f16813e6b32c4\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6c14dca85e4201dc\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"7dc9ec16496b07bf\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"89b9c136a8ebe9c2\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"bf303df437e4e3f1\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"aabf0ac1f486b9cd\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d08cdecfdc37a91b\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"76bebfc9c90439a0\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"fb0a9e830b650df8\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"91bd2665c3e1c156\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"6150da9d827f8a03\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"268a12f04c86a693\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"d9441cef48fdff9c\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"e939930feec70827\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"e57bd13475757a30\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"b98a082eac48dd7e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"92345d72a45dfeb0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"1fbcce51266d2e7d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c0f6ccfd10fceba8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"f585dc64b0a4d783\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"b1f44064de5ab9a9\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"7b55829f4b385468\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"8ab3c721d5825e39\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"c86193efe74f6f87\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"784014b5f1f99121\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"2fc730198430a2d9\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"75208622333aa76b\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"c31760ef9d9c1293\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"7fc98698dc217c0a\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"d094233f87230d2b\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"4610a3c9d80c8a2b\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"10c7423290f090fe\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"47ce125fa8c45da8\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"5b9f213a005b351f\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"ce805de8716097a3\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"2d670d7bfb4522fa\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"1b6785b7a3f92d7c\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"dfc7e97c6af21e7c\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"7971613af155f234\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"d65523a998401521\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"9a344d52e57c1d3c\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"41b61b1ad0d217f0\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"1dc6286bfe8d2ba6\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"578bdde4eafca470\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"bc726edd1df071aa\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"23798c9c4096c3d9\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"5edc62fd7332d812\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"03edd91e7b9baed7\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"560d02b92e96ca8a\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"9fa7cfb2712b1f0c\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"03c5f3e887635847\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"5226ee7c36164201\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"49e1a4d91a0730e0\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"997a14a57ff9afc4\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"2920711e9bd0095b\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"19b84bdebcbc2256\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"2cc4d86710f446a1\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"94f68fcf32fc7dea\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"dbead18ffd7cc764\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"03ec9aa47f75d1e4\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"922796b2cf6cb176\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"cbde3301c0df1b19\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"b0c6d41c60ccb3e3\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"ebf96060710a43d2\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"39e96c7e84d30a73\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"aac262f47a578ec6\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"4d2bad6d8a3f3fee\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"083e6afe8de1ed3f\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"3cd2da10ef57a597\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"6690fd0fe54e1d4c\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"34d2b005a6b4701f\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"8ca335459d0e5402\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"afe5c3dd6410969f\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"fb458c7875706ba6\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"ac50c2157686eee5\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"8f60d730d6a4c63d\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"deb9e7e106bc1bb1\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"f4d2fd417872949e\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"7a1a05129c9bc090\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"f5ef56e1ae439d87\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"bd61025aee40001e\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"06084a1d138666d7\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"09ea4a1dd71d0f21\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"250903d029445de8\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"7aca77284546de31\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"39a10a4e425c3f23\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"5f7ae60d6885e93f\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"82f4c65b3d4efb22\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"d6a587756d508d90\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f9f358f1634b783b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"6118c195384ab64d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"5d9cdb1612b9eeaa\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"153a564797614b17\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"246c7fd8a5235f75\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"39642aca4560be1b\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"70220da38767b98d\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a1807524a22475fc\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"fedc76e98016b696\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"a6565115d96dcf1f\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"04e69c862f6b015e\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"316405e29352c0f2\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"bc3f18f26e318402\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"f8693b219ed895a8\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"3b1b3e13f679ea89\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"d7222469383fcbb6\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"f0ca8ba6790c3caf\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"3a4dff137fb05b3d\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"9268da486d55c55f\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"db30b44ab41003fe\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"419b85e719751243\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"a6571f84aece6a98\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"ede0c83486a74d69\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"9e82206f4ba64239\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"82af5a8ab94cbd7c\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b59f074f6e307011\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"7bc5d78ff31ed1af\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"f3f66269c4a85d17\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"5f9c4b3c90bddf93\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"4921ddc445e508ab\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"1627b9a4b811a099\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"1e755e55f4135363\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"4a759726b9f871d9\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"929f364708978de6\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"86d1c4ff2d9278d1\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"d8155303a124c961\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"aca022160930df34\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"2f9a0363b838a026\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"5216d526667bf8df\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"1497f946de7695b8\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"fb2d154a58e15105\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"dd94e941632abfba\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"c8b04cd540e3351a\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"e9f544f446d94cb2\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"c3152ca75cb5a76b\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"c93723f666f700a2\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"d3b9aec67ccbf3dd\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"b22c35d97181ae70\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"a6148a5ca8264179\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"fa9711699f575021\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"d0ae5823ac98ae64\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"750de7a410a157ab\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"467fe020fe57a20f\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6496319b2792b3b0\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"79f89c8dc79340be\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"20088ea52f0af2e2\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"64ec48377adf1d5f\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"36cb39eb95525e7a\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"40fd517f002365d1\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"fbabaf6ab3c75c92\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"39c20a11cf4ba359\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"63ed64410b137c19\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"fb7f344fe4862889\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"69a202aebef33ed2\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"b493e70509524605\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"4f7e9900f6c50931\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"72ceea3cb7f4ec91\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"957a750895063da4\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"9799d8cadade1e90\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"fd48afababdd569d\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"e71602a7f39056e0\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"db14303924a06fe1\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"aefaa6ecd147cd73\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"f84bc7e4eb0297a8\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"f9a63d780cebfa3f\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"c79bddefc0481bf9\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"f19162565987d0ad\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"27bfaeeef5d22678\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"271840efe9d0577a\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"677e118d681d5803\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"8876ac85f083ada2\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"cb99557394c563a6\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"1b1077d2a36a61df\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"275eb88f2cc085c0\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"2f37bd7f340e4cee\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"de61e422336a411c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"b0914a305ad23a20\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"cb6d032fabd3d98d\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"7f179c88fe32cfbb\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"e4edae3328952d2e\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"3b7a1b6dbcadee03\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"cbaf2d82b2efc58f\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"d1a33532a61b5da8\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"4aaa190340d2a8fe\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"e0cb522b3980310b\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"3bc6d673a6a41eed\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"290365a2de389481\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"0f11c4cb9e1d6ecb\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"5953b550b647d335\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"49e02c8f1c2cc0aa\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"fb35eb5ce517a096\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"a7b64d4d42d9b5a0\",\"/knowledge-medium/src/plugins/geo/index.js\":\"09146d505d651869\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"c8506ea640ea0f67\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"3de3add389baaf78\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"925841d9b60fe906\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"2e3e12e99d3de99d\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"6a1afaac97fa3147\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"6a984dae8cba3813\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"e6de7f5b36452ba4\",\"/knowledge-medium/src/plugins/geo/query.js\":\"eaf57c70b68c58e1\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"86b25a49b310a417\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"73b39ba4af14e63f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"a006d27a517f5f7e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"4c0b563a6c762237\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"2428c98c0a4e5fb2\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"0783c3a3bbd138a6\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"851ae4e966482dbb\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"0507316a911d8f7c\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"a6c06039f0e8d3a8\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"0f01462dec259941\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"95a9e555d8803627\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"3e877fafd33d2b40\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"905e1441dc4a6224\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d7f624aa98fa65fa\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"461606708a410646\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"b5c96f602a488c4e\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"960f4a9742114bc0\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"7c5dd225b8a859ed\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"316db7f53cbc3dde\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"c727c8bb495aa6ac\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"a9afed3b8eed7d21\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"1f00c1e238f199e9\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"b341842cad16eaf6\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"7fa9bf212a467a17\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"8e627b5e55d4a173\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"ad7924464f511083\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"bf17cfc81ddbf51f\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"1855f2fedbbf81ed\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"4f8661d866b3bd80\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"208611134183330f\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"449f4b949b0aba72\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"e20c27a04e3a4d96\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"bcdccfc34454cff3\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"782a5c18c449c212\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"0ba7f7a33050ced2\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"98c10ef815abefbe\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"10cef1f7468c9681\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"ca30219e941d37b4\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"70ab001997550f64\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"830f94ec3cb11a17\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"d542b5951f560077\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"bc95eb03736c4025\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"64d3c0cc14cd9742\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"f40603fc74eff747\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"001a9f1c97c5ef19\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"34414979291ba7ef\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"13058c64ae04b568\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"beca2f68b9f07b45\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"1bcc963599a8f0aa\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"d77bb902ce90502b\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"97d13c36132e20ed\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"32ab691aa36903ea\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"c7881eae08f01fdf\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"9a421f7a22949b37\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"5af7ad1b0bc54e8d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"adb9549a55968c00\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9a36e86d5f3d23e9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"040aeff408796105\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"59746eb507e3a718\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7ede2d47bd085d51\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"d6aca324ca0e3f94\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5d0cab7f3ec48c1b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"e6a43b37493808ba\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"c991e143a96c533d\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"50621149edfb11c7\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3be1fc23d378219e\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"d749dc2b4d957ad6\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"716cf5b172839a13\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"d233cf66c561ac9a\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"0cd49fbbb0545da8\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"67198a6be1b3885b\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"a521fc7c59a1072d\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"cf962bb686d7b10d\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"3ec63a2aa1e7442a\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"766da87c0e0f36fc\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"5a1f271c8fcf3d06\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"b0e7e706494da610\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"6a0b75d40c1f3b75\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"76bce76422de26fe\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"9d41f4144afc6693\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"8183552bec405be3\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"2bde53bcef31f01b\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"639a61ac55e4d986\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"f5a385e3e8745fcd\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"a3da9884c3f03ac6\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"47eec0c017dec2af\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"c4f7c54946005c91\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"fc0aeba637e448dd\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"2ec7fa9c0d6742f8\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"2df440814bdcee0e\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"26ae078909dd8603\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"c0ae3ea0c74c2d49\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"6352f77ed44482d3\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"c2d954b17e553604\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e185e3c2be1ceb51\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"dc56de552e047edc\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"c6693bbbda422149\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"02279e1061926aab\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"325b509b15500887\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"a055b66916aa35c9\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"73f5a6243265bd4c\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"d8e7ab75749337c1\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"6118777b56e83e1f\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"6f168f17799d4c59\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"cf13260f38becf53\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"935140e5a8e633e7\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"205f57b8bb41580e\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"59520e1742317445\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"c916ada72969fe96\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"84798105837a91fb\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"2785ddd6c08a6c9e\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"fb0feb9e58dc8c82\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"3d3af5be3a6df649\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"c3b0dd6a7ca8de3c\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"8fc338471984d648\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"2926ac54c79bf23d\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"0fef0d1ecdae2719\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"baabc700e3636e78\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"54713974d454cd80\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"62bfec6e44e667b7\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"36349175314063c8\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"a1da22efa4a76d6a\",\"/knowledge-medium/src/plugins/recents/index.js\":\"eb596bd81d2b380b\",\"/knowledge-medium/src/plugins/recents/target.js\":\"bc0974c7b1b0c8e9\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"d1a1b22b98866ed1\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"c89b308094712f31\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"6610ed260a753393\",\"/knowledge-medium/src/plugins/references/index.js\":\"4ffdb6abd5258abe\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"a2905357a982e00b\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"62507b35b43ab02f\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"420a53e6030a6f56\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"db6df1560133e7f8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ee4cc7563c712156\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"440e896bde77573c\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"ced1d3439b40e660\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"a9ab868b534f586c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"1e894c95ad1637af\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"6f6b9e6b21d3cdcc\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"4e9f1da1e73dc7f8\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"35f6e6776d536e57\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"17367efce9ae7f3d\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"89fcda0ac3b06ab9\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"a87fc490d08e6b3f\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"3f00bbc4da40b608\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"0e45e9f8141bd70d\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"6bdcf3ec46ca8c50\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"889f92c2383990d1\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"1419f3fe88eaf9b8\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"dd42e0cdb4716828\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"486f4fc681485433\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"6105386a32dac261\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"b9e8ff82f3033a5b\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"e2040643c1b2ffd6\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"ff9f6bcba005c187\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"25c2bfd9299391ad\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"b3fdd63eae4db764\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"c54d50c378d8f468\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"f3999701cb03b67a\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"885dd073af31d569\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"ba60bbbdb95266ab\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"b1185891d47a6f91\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"ae8242270adaf559\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"4612e3e5aef6a6b8\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"4db9b67640e7e190\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"e5185b2778fcfd92\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"6a9f4d959b3658a2\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"678d20554e7448d9\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"e4088a3a3806d859\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"554ac20522a4052c\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"237bf700845dde13\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"edfa3fbe390226f4\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"cdd025f45721a003\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"ed2a0fb981fcc0ef\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"082859cd12fd5a85\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d7fe2a70a87333fb\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"bc5f5b9f9507323a\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"0eae954330e30033\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"e81f94b99b2048d1\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"977ad88bcdc0de8e\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"129d33ee8f8f9ca4\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"6ad58b6759933b07\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"99a10db712259451\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c7f6778546650f78\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"db00384de6ac6711\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"f95863938cfefd14\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"8bae04f7ddbd3de5\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"bca82e718e03400c\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"c4f3c6341c730889\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"5feda4b0505e3402\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"f1a6e1b49404723d\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"a2af0379080705ed\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"f2203883f53a0b9f\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"bc25f49bcecdec99\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"f0693d2bfe2e45b9\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"0652e190ed9152eb\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"566af0604b61ea35\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"06e24cd7bda0587c\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ffab8c58a2b4938f\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"5fc81bfe8a1a4bd1\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"105012db8de11a9b\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"020dfa7a24e870d5\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9dc4d42152a3c55a\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"5b1ea5a2ac2bd4c7\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"be57a76017dce01e\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"09e61b8b93e3c716\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"97f4cc7e66543e41\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"c04c855a1187afdc\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"f7539afb7a6020a3\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"7f4534a8277b0c79\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"7f953c9d37e3209f\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"7e1b5cab80422a21\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"e9b07d0927921d30\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"b89a68274b81d741\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"296e801c06732433\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"9df5f47ee25b7439\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"e3e0747002aa15f5\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"9b6c93d1e433af39\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"800e14d2b39250f5\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"186701fb12b5d2cb\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"9c23c4bc221be195\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"8a5817b1a36d8a32\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"9510cacfaccb7a20\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"3a1cbc96e35f03ce\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"ed3fecd550757341\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"f0139a83dbd7635d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"9df03a3dc12fb909\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"f85faa39deab8339\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"e1abe591697ddfdc\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"f53e6dbb80b63f0c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"5b921888c0cb00d3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ac9a30dd09fb3fbe\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"dc5194f9e79f89f5\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"e25af32af6d6b0b6\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"0662941330eb9cb2\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"8c7e6d3cb436291f\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"26ee89640ed5858f\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"0b2d48a1b887cd1b\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"bedbf88928619ef3\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"988f23f4fe7ed5e8\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"4be6a1d08035cfc6\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"2c09799c10779f5f\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"2b7de3957cc1dd4b\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"eea6b642861fa36c\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"1731ee0a4ac92bab\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"aa83dd1af2e1b173\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"2c6c9381c87be85f\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"c2e7a42044b756e8\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"93adb17fff0b5475\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"515771803bc5e15f\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"e17b190c53effd52\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"bcbbe8efecb45f37\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"173bab922cf69d6b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"88a988a54be6cc9a\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"0c8b8e7213355844\",\"/knowledge-medium/src/plugins/tables/model.js\":\"0f3714ef785684cc\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"7464309ba99f21b3\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"5e17e17dc142ceb9\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"6ffb3ae298ac8d6b\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"117e609322dc6992\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"573a55ddc7f4b606\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"a33c46b846b47c88\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"a971ad761abcf3e6\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"2953644dd2c8391d\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"f3f9e3fc5b708a3d\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"f983367c578e4e2e\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"8fccc09fab189b5a\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"e963b6843bb2f905\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"c2e87249120727f0\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"07657f282735ca0b\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"47eb4bb5cb182042\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"8d9d48db01a135e8\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"6784f5910a0a0f12\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"5ec30a76a8c01ba6\",\"/knowledge-medium/src/plugins/todo/index.js\":\"0b76b6153dcf5ac8\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"c9de0c1bad2964b6\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"9f34dfd82b100145\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"43bd7bc77cede366\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"d54ab1d5ee71bd56\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"13cfe5cf8bc0c877\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"678c3f333ad02c23\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"5fe3e52b42ab58d8\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"7992d1f99eaf8b57\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"c026b95e9b324be1\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"8b413a7792935c85\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"b8fcd24e512457fd\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"ae6a5dc953f1334d\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"45011ee2451878f3\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"4d066ad1f7d95c6c\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"a6c9cff6930b4ecd\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"410c4256af15c7ef\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"e1012e32169c869d\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"63fba9829580bb8b\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"098931e2762fe41e\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"6110a42a3fc3043d\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"36066df778d37bdd\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"18e80f7e2075d9bc\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"87175a04ada32fc9\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"fa1680fed9f48909\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"4ccb5dbb31e05fb1\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"b2b4b0ddace35bf1\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"5d79841cf420ea98\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"f224407ade6518c4\",\"/knowledge-medium/src/registerServiceWorker.js\":\"0911f5a8f9bd4a00\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"d4aca0eeddaf6c0a\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"49c96997644fb4e4\",\"/knowledge-medium/src/services/authStorage.js\":\"57c8495db404b222\",\"/knowledge-medium/src/services/powersync.js\":\"c87efd44b8d97157\",\"/knowledge-medium/src/services/supabase.js\":\"fdc34a518a589070\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"a31861ed0f647c92\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"4f6cf96e71384536\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"73a4b889b610e40b\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"779dd7b356290fdc\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"388bccf9fc75f523\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"0d443f305bf230a1\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"1acee97b12539652\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"c9146f178a24bbbc\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"b8d6ff24f9472a30\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"da8ea984df30e46b\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"a63bc146e1e03393\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"12f47f2771ae588d\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"05e64a68eb811212\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"6163dd9d88c4390e\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"3366e944dc24e929\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"1e4b9c658787c02e\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"8f107d2486099acf\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"438c5be7de12e023\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"b582d3f277eca34c\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"6b657bf52d0eff0a\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"5f2e933eb15288f0\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"54e66c462be14c35\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"a5a45996e407cdcd\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"0cf27b4b6f5169ec\",\"/knowledge-medium/src/shortcuts/types.js\":\"a58edcc35cb32bb4\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"b71522b58cbffedf\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"432d58d824dc44d4\",\"/knowledge-medium/src/shortcuts/utils.js\":\"675ed6c642184778\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"0aa95af67f46bdf4\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"08c274b8de01e95c\",\"/knowledge-medium/src/sync/byteTransform.js\":\"8e8ccef38fcf74ba\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"b56be8a24801b483\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"d4254fc4585b6aff\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"5e42e78570d9789e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"971c9f938e866fc6\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"a74ce4ee661bf6f4\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"32111928fe9fd12e\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"ae819f5e671d20d2\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"61ad7478c89badc6\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"314a2386b47475fe\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"da866f19be677d81\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"3fdf9f6da84639e9\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ae5ab35f959a9af6\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"e3208c4fa4f85445\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"30a5fd6c28563ebb\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"9a6f1a0796a88cfa\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"7254eda83a2b9b6a\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"52b0c4ff174cf46c\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"2073a3c71df8d8ee\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"43b7444f49da1212\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"2c481b00305b6de6\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"634f521077eea11a\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"86ec4d41e59ae70b\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"15a3f6b110034be5\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"51c6b952e704f747\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"ccc8ba91e7574587\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"c626a6674b0e4993\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"c04c03e4bebc9d14\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"bdbe9d1e6d39d7b5\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"c44f4181b44cb296\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"f559a150239cf922\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"92e3a4c439c3b0a3\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"c718fed70fecfd03\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"976b4c7631d63c6d\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"5c7c5b3e45ec459f\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"9242c5dc434e17ba\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"740fe1fe172eb19f\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"8746b496cacabe3b\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"90cd8a30e6c707f3\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"9e578dc6f4d4472c\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"7512ec2ff38aae8b\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"4adf2a265a80bf52\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"5bb9fd4ac148f237\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"eef1d5e237815f7b\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"34cebfd3ad070428\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"5c7273b2031baa73\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"88fbc86a0fb9a380\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"8a2e0b274d7e1384\",\"/knowledge-medium/src/sync/transform.js\":\"a0adfc47fce490af\",\"/knowledge-medium/src/themeBootDefaults.js\":\"e89004c8ad0af859\",\"/knowledge-medium/src/types.js\":\"3d93ba2281ea5ea5\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"bce1cfbdd4917ff4\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"b3491d945cbf5ea6\",\"/knowledge-medium/src/utils/array.js\":\"83f12dc2a74e68ac\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"bf55ca6ea0918860\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"3812895588a0a238\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"3700ffd3ca2b3027\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"52e48cd7823cf607\",\"/knowledge-medium/src/utils/callbackSet.js\":\"a54269fa38b6522f\",\"/knowledge-medium/src/utils/clientId.js\":\"bdad9d2305a3a9d5\",\"/knowledge-medium/src/utils/codemirror.js\":\"880f44b290097dce\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"6dd73b0466b2449a\",\"/knowledge-medium/src/utils/copy.js\":\"ced451424fade027\",\"/knowledge-medium/src/utils/crc32.js\":\"c226af5880f4afd8\",\"/knowledge-medium/src/utils/dailyPage.js\":\"35dc3b94c5cb5ffb\",\"/knowledge-medium/src/utils/dbForensics.js\":\"98190775c747f5d1\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"51e8dadbec5f9ca7\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"0bd535189a3cc56f\",\"/knowledge-medium/src/utils/dialogs.js\":\"eeeb30176dfcc7ac\",\"/knowledge-medium/src/utils/dom.js\":\"c148cc7e38b58afb\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"ac5dea7f39cf78ff\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"1983083b3f455f81\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"973f95a2a0fc2ed2\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"cfbe195b61394393\",\"/knowledge-medium/src/utils/flipSlide.js\":\"c816468d9a7ae08f\",\"/knowledge-medium/src/utils/fnv1a.js\":\"a83d422dea1bc1dc\",\"/knowledge-medium/src/utils/formatBytes.js\":\"f36a2a8430286fdb\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"cc5fe632b391c7d2\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"f6641469dc48d003\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"ad222ce3d6953c88\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"14ed9b41f62907cd\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"9f6abd439586014e\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"beb3623566b99533\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"ecbb0d6d7fffb121\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"34093964113b38ca\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"cacc43a9cd2d0b6d\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"170939831cfda8ce\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"842c242d421c5def\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"b6cdcc39abc54cf0\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"f3eeac56c63baadf\",\"/knowledge-medium/src/utils/markdownParser.js\":\"cc3a4efc2196b1eb\",\"/knowledge-medium/src/utils/memoize.js\":\"fe9c3f04d8a175a9\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"a4018ca0efe80ee4\",\"/knowledge-medium/src/utils/nameList.js\":\"b41cf90701725004\",\"/knowledge-medium/src/utils/navigation.js\":\"0b6d79edafea3971\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"ff3b54e8559fb69f\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"64bc19e7c590dccd\",\"/knowledge-medium/src/utils/panelClearance.js\":\"77a07a1c3d843b14\",\"/knowledge-medium/src/utils/panelHistory.js\":\"b66e7a15ca0a1050\",\"/knowledge-medium/src/utils/panelLanes.js\":\"c870c881a003f68a\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"9c95c8a4d4a1fc48\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"0f6d11e25be14e7b\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"0db831ddb9889026\",\"/knowledge-medium/src/utils/platform.js\":\"f1f89dfa131d90f7\",\"/knowledge-medium/src/utils/pluralize.js\":\"37f1f9ed6566644a\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"b3b75c58f649e83f\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"82bd4f2a41fac7b2\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"d4ee3a3d547764a3\",\"/knowledge-medium/src/utils/react.js\":\"a5463bbcd4e82bce\",\"/knowledge-medium/src/utils/relativeDate.js\":\"f3a431dc129e60c0\",\"/knowledge-medium/src/utils/relativeTime.js\":\"f23ca0a7a16e515a\",\"/knowledge-medium/src/utils/renderScope.js\":\"36b6ae04d59232ea\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"01435babeb5fc3e9\",\"/knowledge-medium/src/utils/routing.js\":\"9679c1855d1d241d\",\"/knowledge-medium/src/utils/safeMode.js\":\"ef7886e21214a81c\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"935b3720994a7814\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"baac1c8cfffe4351\",\"/knowledge-medium/src/utils/selection.js\":\"c0e827431cf577a0\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"3c9ef13321e391dd\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"bb654ea1e3e7a508\",\"/knowledge-medium/src/utils/state.js\":\"2fd489d7aa07b7a7\",\"/knowledge-medium/src/utils/string.js\":\"024787dbebffc08b\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"d7bc9f3530d461d6\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"a821fa4d5aee6701\",\"/knowledge-medium/src/utils/toast.js\":\"6323129cca4cd6ea\",\"/knowledge-medium/src/utils/toggleStore.js\":\"7b91654c127cf57d\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"beb878b6f5e87694\",\"/knowledge-medium/src/utils/userActivity.js\":\"f71a4c5e91eac384\",\"/knowledge-medium/src/utils/viewTransition.js\":\"eb673364915d7824\",\"/knowledge-medium/src/utils/viewport.js\":\"2672f97475a8455c\",\"/knowledge-medium/src/utils/webLock.js\":\"b87e62781c3af09a\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"7dcb6f053bc39db0\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"be54dfbec20bc098\",\"/knowledge-medium/src/utils/zipArchive.js\":\"81c56735fbd97880\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"47d90e4242c21b90\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"0dd5ee34533221a6\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"48b9cdbc947db579\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"72f29f4900935686\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"39f11bfc6734713e\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"9dd89652ac530481\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"e6ee42af238ffdaf\",\"/knowledge-medium/src/vendor/react-dom.js\":\"a72ad0ebffebef75\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"0a159e6659a38298\",\"/knowledge-medium/src/vendor/react.js\":\"ed88b857c78f4d47\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

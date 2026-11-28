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
		buildId: "d617071dbb7c-77730d62",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"3aec188872748aac\",\"/knowledge-medium/index.html\":\"3aec188872748aac\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/assets/FacadeVFS-DLOcWWwL.js\":\"850f219ddf073864\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CCl0iEyf.js\":\"ecd1e7572ee8d153\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-Be4CRYBm.js\":\"a633cf7f9b8d8a9a\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-FAfYH73i.js\":\"324fd1561032e314\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-CBj9yVpR.js\":\"39579bdf4885c0dc\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"c7aa3b3f1f890ead\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-yWk54ani.js\":\"9ab0e61c1c5c42e4\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-Con1Z1Ef.js\":\"096bef330ba5142a\",\"/knowledge-medium/assets/MemoryVFS-B3TIXXid.js\":\"074188e1e97c44a2\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CwdzXHwm.js\":\"d245518a62380817\",\"/knowledge-medium/chunks/FacadeVFS-Dz9oEZ0S.js\":\"3622d5fc10745f7c\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-B2TCZxg9.js\":\"fbeaccb9c6f4a401\",\"/knowledge-medium/chunks/MemoryVFS-CRv_WhMK.js\":\"aea473fcfcbed7d0\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CArHmfwF.js\":\"6484d077aee9d358\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DHKt93gk.js\":\"fa66de469cd3899e\",\"/knowledge-medium/chunks/Preview-D6FCrVU9.js\":\"b9a176169babb879\",\"/knowledge-medium/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/chunks/card-DcSGG1KE.js\":\"da7c3836d857435f\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-2BR5U5Qu.js\":\"dbfba3e90d79ad38\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-BJVF_E7s.js\":\"900a02d78b396b39\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-B38iNfPq.js\":\"7db6e3137ad0e40d\",\"/knowledge-medium/chunks/react-Bq1GI1S3.js\":\"a4f7d134c3d36b01\",\"/knowledge-medium/chunks/react-C2sJwTSD.js\":\"eaad5d39b797b072\",\"/knowledge-medium/chunks/react-CIMlQQYm.js\":\"6f97a7f91bf11c13\",\"/knowledge-medium/chunks/react-CivUJzX2.js\":\"d2bac0355068d5df\",\"/knowledge-medium/chunks/react-CokHJu7X.js\":\"ff1aecb1afa3e643\",\"/knowledge-medium/chunks/react-DfS19kSo.js\":\"7528ddf8d87d1db8\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-xofCZtpe.js\":\"602c4a010ecaa979\",\"/knowledge-medium/chunks/react-dom-server.browser.production-C8hKXOzX.js\":\"174a7e85a46bf5d9\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BmvQexU_.js\":\"d5bc5332509c4ab4\",\"/knowledge-medium/chunks/react-hzZ6e1S3.js\":\"c0719837e89393af\",\"/knowledge-medium/chunks/server.browser-KRoBwBd2.js\":\"e44487c2721d582b\",\"/knowledge-medium/chunks/textarea-BRaAHhAM.js\":\"e648861d5ed4c413\",\"/knowledge-medium/chunks/ui-BaW-uEi3.js\":\"1d26b463ff210868\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"26b04c75f90018d7\",\"/knowledge-medium/src/appUpdate.js\":\"8e55583911b1da6f\",\"/knowledge-medium/src/appVersion.js\":\"9140f4406dfef768\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"ac714fa8405bfda2\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"02f5eedd0f45b7c5\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"8565c67efe655472\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"358b55bd172f36d4\",\"/knowledge-medium/src/components/BlockComponent.js\":\"59cb71741cee075a\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"e4109b5c3cd12777\",\"/knowledge-medium/src/components/BlockEditor.js\":\"e858d7919f614f19\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"da5cbaac9bce737c\",\"/knowledge-medium/src/components/BlockProperties.js\":\"04567cc7ffcde3ea\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"4e7b6335e00ca5e4\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"808770f9901d0d0b\",\"/knowledge-medium/src/components/DividerHandle.js\":\"ff1d1ebdc00ff983\",\"/knowledge-medium/src/components/DraftEditor.js\":\"a6205a025a829c7a\",\"/knowledge-medium/src/components/GutterPill.js\":\"6c83ddd3d75a8456\",\"/knowledge-medium/src/components/Header.js\":\"5f5092bc4ba65d64\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"18ab6db42837a178\",\"/knowledge-medium/src/components/Login.js\":\"fead2f8ca34242e7\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"792dfbd43f515155\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"a33d3d4bcdbcf3d9\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"e2a56374c5e08ade\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"43199f8f89dfc06e\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"7ec6788934a76358\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"4b98f3993a4a9379\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"84bffab98530a212\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"ee051dddd531bb64\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"9d07b83682036ef8\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"02de73eb83d0b723\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"a6a574124c8b2f37\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"edfd0ba036c90759\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"b35c391453ff87dd\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"c38a14c576716451\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"e8831d020987b172\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"56e4679d82879e19\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"64e6acf67bcfa640\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"dd2a1561bd18d587\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"863dc429b51051e7\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"f37babf3d2a5535d\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"35756ee916e1310a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"2fd409481f68ae22\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"00e8953eb5e14165\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"cdf8726c42fda0dc\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"4d27142599304c10\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"d3130d35f0f1c380\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"5dc70fac0efbf968\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"c2a0234ca2d6b3c7\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"570ac7e68825c64e\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"444db77257795f88\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"83684d130cedf141\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"add28eaad2f107e3\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"8467790c7adac4b7\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"7f53d5fc6c26485b\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"bd9cc21b0d810ff5\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"61c5bae14044d06e\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"73b03c062cee132e\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"069f75205027f0c6\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"85b3c7b0f12169ba\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"060a2811c9da8b78\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"a75da1ffab6afb90\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a1d85cb2e3844afa\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"fde3be2fdcb06211\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"427cec9a7d5772fe\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"5ceb302957002137\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"c78f0cc8f96affd2\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"9d309784b3f64a0f\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"f52b9e00a762054f\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"361c4f380d981c48\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"2e784d48b8a578b4\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"d175065f6327bf59\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"f9af271bdc5e2ca5\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"3daab5444ebf31db\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"f74b5cde2e4da7dd\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"536bddd5dcb7d03d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"36771c0f788b468a\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"4756f79bf0b14dc0\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"b86cdb614922f945\",\"/knowledge-medium/src/components/ui/button.js\":\"16f4699d367ba5bd\",\"/knowledge-medium/src/components/ui/card.js\":\"a0f8bebfa229e8db\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"afab2631f551e22a\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"9dfea4c14140f6b1\",\"/knowledge-medium/src/components/ui/command.js\":\"7edea265ee2daeba\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"0b1165755387de11\",\"/knowledge-medium/src/components/ui/dialog.js\":\"834e4b611facf75d\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"dc2206f441da1f40\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"80efcb7983858764\",\"/knowledge-medium/src/components/ui/index.js\":\"e8cdfbaaa776eff3\",\"/knowledge-medium/src/components/ui/input.js\":\"f32599a378cb0e07\",\"/knowledge-medium/src/components/ui/kbd.js\":\"0542a2a465eac259\",\"/knowledge-medium/src/components/ui/label.js\":\"3ac0426edc015e32\",\"/knowledge-medium/src/components/ui/textarea.js\":\"e9c7161251560aac\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"7130fc5d692aaf6c\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"1de27c01cdcf8037\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"ff0a5be7503980ea\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"61ac53ce61ffaece\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"291cf03ee7291f0b\",\"/knowledge-medium/src/components/util/error.js\":\"76389ffd22431b6a\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"d46afe606e0d9b57\",\"/knowledge-medium/src/components/util/suspense.js\":\"2f4b4fb8c10060af\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"804b4e087df8faa3\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"551b9b427f6d39cb\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"09b6f7111d8ec7ef\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"b573fd3478d39753\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"10fd0850a99ce169\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"676a1a20d9c3c22d\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"7d4d283e2639790b\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"5485a15660aef821\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"db6cc04be0125541\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"ff175146b67b6a8e\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"5b3759f4da21add5\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"741034944cf42bb7\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2310620ec89d59ba\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"c75ce8b2f1144836\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"373024ff99224ab9\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"e0121f1ffe576ed0\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"192c83a02dd03344\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"28315bf67eea8efc\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"606bf074efe1b066\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"7ccb102bb33abd33\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"725e1de8ea283fcc\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"6c99efde1ae48ae4\",\"/knowledge-medium/src/context/block.js\":\"d853c21b03fb0861\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"ba9f60f2e737640a\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"a57b018974edf34a\",\"/knowledge-medium/src/context/repo.js\":\"5a5a84751ba1b7a0\",\"/knowledge-medium/src/data/aliasClaim.js\":\"f01d556ea2ab5f30\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"0ddcbd9ca9a04e7f\",\"/knowledge-medium/src/data/api/blockData.js\":\"ea32e9549427322b\",\"/knowledge-medium/src/data/api/blockType.js\":\"c7120ec88c65719b\",\"/knowledge-medium/src/data/api/changeScope.js\":\"6ec3f69d7bda088b\",\"/knowledge-medium/src/data/api/codecs.js\":\"0f1d798379bf1a66\",\"/knowledge-medium/src/data/api/derivedData.js\":\"6c22457327327793\",\"/knowledge-medium/src/data/api/errors.js\":\"2e6632041a72953b\",\"/knowledge-medium/src/data/api/events.js\":\"8229b35ecd2d1cb4\",\"/knowledge-medium/src/data/api/handle.js\":\"fa99787730152b9e\",\"/knowledge-medium/src/data/api/index.js\":\"a6196db7660809c5\",\"/knowledge-medium/src/data/api/mutator.js\":\"38af358aea3bee00\",\"/knowledge-medium/src/data/api/processor.js\":\"ef8f0d8083ceb570\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"df1d865cfe063a4a\",\"/knowledge-medium/src/data/api/query.js\":\"d730a399d7be3c6e\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"01dd1dc226942653\",\"/knowledge-medium/src/data/api/schema.js\":\"fa99787730152b9e\",\"/knowledge-medium/src/data/api/tx.js\":\"fa99787730152b9e\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"2407701591af19fb\",\"/knowledge-medium/src/data/api/user.js\":\"db692ecb1da86d74\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"105e0df22a145da2\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"bfa7774abc12f66b\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"37b7b4403e08586a\",\"/knowledge-medium/src/data/block.js\":\"3ebdb62b0f7a6b7d\",\"/knowledge-medium/src/data/blockCache.js\":\"84607738cb4e11dd\",\"/knowledge-medium/src/data/blockId.js\":\"b8273736714b3eb2\",\"/knowledge-medium/src/data/blockLiveness.js\":\"a0145463fa88d415\",\"/knowledge-medium/src/data/blockMerge.js\":\"7069f390acec5c7c\",\"/knowledge-medium/src/data/blockSchema.js\":\"c92a2070c8cce099\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"fe63867ec2921556\",\"/knowledge-medium/src/data/blockTypes.js\":\"8beebf378d6c7908\",\"/knowledge-medium/src/data/childrenView.js\":\"a2add597cb760e87\",\"/knowledge-medium/src/data/clientContext.js\":\"f9c32b73ea0145a8\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"0685cc76cfe6fee7\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"d6adc98b460436a8\",\"/knowledge-medium/src/data/derivedIds.js\":\"eb15f564fd4fb71c\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"9c8144d7cf182a4d\",\"/knowledge-medium/src/data/facetBridge.js\":\"297d7b66311e60cf\",\"/knowledge-medium/src/data/facets.js\":\"39e5701c3cc0faed\",\"/knowledge-medium/src/data/globalState.js\":\"d374c22a95c39cd6\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"b0d0831bddf495e6\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"604faba4eb62ce8e\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"421bf6a615c0af9d\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"457a25bbef703cf3\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"71bc11b35eebc75e\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"af4b433d01955542\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"5703531a031cd403\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"f062535dd1efb686\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"d89dde6e23423aed\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"dc73533d1bfc252d\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"754c56000387d40b\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"dcdb53356dfb2af8\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"b932c6abe4b30c48\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"12f3b0d241f1e302\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"bf81420de077c05a\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"904dbc46607d0bec\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"6386954633f9060f\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"2614fd8b880e8528\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"5069f52d51a16119\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"106278692965810a\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"e2e8a981c864b995\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"f4c655dc4f063e14\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"bd0a8a132158080e\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"393e609cf307998d\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"9141ace900e69e0a\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"b37f73a37c58ecac\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"431d2dd4f4c4ffcd\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6a015a4e3bea0032\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"e9398b081655bb63\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"8ee38dff8732cbe2\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"d658ed627eb6399d\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"9e40e0dc47b0e0f6\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"28bf3fad0fce59eb\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"4ed70bb447fbda2d\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"82672eea3e65d75a\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"8ca1ffd367435a99\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"db0975725291ed94\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"df6a940abb6ca755\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"75dae3c4002fbf02\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"197c19c297e2330d\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"9a76f76cdfd522bf\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"3a6952e279c7db9d\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"070793f82b6cec57\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"e7630193bd70a792\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"574efe5cefd54355\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"f34ebca36f048d31\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"81e06234d02f9eb4\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"2d1d8fd9871b8e0c\",\"/knowledge-medium/src/data/invalidation.js\":\"78554cd8e01f881b\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"970522e0c7138b16\",\"/knowledge-medium/src/data/kernelPage.js\":\"e72802bd24a9c0d2\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"33692e38cacc62fc\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"abefba5e51fee8bc\",\"/knowledge-medium/src/data/localDbStorage.js\":\"ffb92d3abf70262c\",\"/knowledge-medium/src/data/localDbVfs.js\":\"6b705ab676cfdf68\",\"/knowledge-medium/src/data/localSchema.js\":\"5030acd4386f3f4b\",\"/knowledge-medium/src/data/maintenance.js\":\"1531f55c991d7d51\",\"/knowledge-medium/src/data/mergeProperties.js\":\"0e6ea65fa68c2229\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"20d0361c9f8ea4c7\",\"/knowledge-medium/src/data/migrationsPage.js\":\"f612e66747faca76\",\"/knowledge-medium/src/data/mutators.js\":\"5c4bf6158c95771a\",\"/knowledge-medium/src/data/orderKey.js\":\"f433a02375f6cb33\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"51e9cd62ec9ff6bb\",\"/knowledge-medium/src/data/outlineSurface.js\":\"b60eb366eef607af\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"98e56f88bebdbd93\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"0753e285af11d72a\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"1eddc72f9d3a8166\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"023bf60dcc785493\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"043748731bede5cb\",\"/knowledge-medium/src/data/properties.js\":\"ee6b085528ac25e3\",\"/knowledge-medium/src/data/propertiesPage.js\":\"744495bb95ecd6df\",\"/knowledge-medium/src/data/propertyChildren.js\":\"7f96365bcfd9f55d\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"13b2af094b08eac3\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"f84e82593e7a7fcf\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"cc5471d1e46b264e\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"edf5c8fa2b93e8e7\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"78c26f023229c569\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"52689267bcb14758\",\"/knowledge-medium/src/data/propertySeeds.js\":\"a074995111efccbd\",\"/knowledge-medium/src/data/recentsPage.js\":\"0ca98a45d9ecc59e\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"bcadf4f9e469c3f1\",\"/knowledge-medium/src/data/referenceBlock.js\":\"183926c8e5af4b21\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"be7bef37d2e71207\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"aafc5b0de4263508\",\"/knowledge-medium/src/data/repo.js\":\"ea87c8cc5e25dd70\",\"/knowledge-medium/src/data/repoProvider.js\":\"95547d5e401de809\",\"/knowledge-medium/src/data/rowProperty.js\":\"d9281dda8a79ed22\",\"/knowledge-medium/src/data/searchFilter.js\":\"246775660733bd75\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"36e4e46a5a22a538\",\"/knowledge-medium/src/data/stateBlocks.js\":\"98bd8d3cbb58e237\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"f1864a2a173c79b4\",\"/knowledge-medium/src/data/structuralInsert.js\":\"b82c35716a53af5d\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"d051002874ebdcb0\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"84ab2ddc07db3981\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"2669a084e6d5a2d5\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"caff4518e3192422\",\"/knowledge-medium/src/data/targets.js\":\"0e6060ba228dcf4f\",\"/knowledge-medium/src/data/typeColors.js\":\"7b46bbefe946758b\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"3726adc9b3e2d3c3\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"251359ce31823ac3\",\"/knowledge-medium/src/data/typeExtraction.js\":\"1c08d00012ad4d40\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"8e25921da86867c6\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"32eec5444307dbbb\",\"/knowledge-medium/src/data/typeSeeds.js\":\"9d8424e38cb73192\",\"/knowledge-medium/src/data/typeTagger.js\":\"cadcd2fc2cecb328\",\"/knowledge-medium/src/data/typedRecords.js\":\"53022d1cb88e5bca\",\"/knowledge-medium/src/data/typesPage.js\":\"bd9882654264afd7\",\"/knowledge-medium/src/data/userPrefs.js\":\"9f8ef80ec5217b90\",\"/knowledge-medium/src/data/userSchemasService.js\":\"8c219cf23145ccb9\",\"/knowledge-medium/src/data/userTypesService.js\":\"9950ac31174a2908\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"6cd7d5f5b589dd7b\",\"/knowledge-medium/src/data/visibleChildren.js\":\"612e12d136208031\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"dab0f15ce7d473a4\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"0dadca220a7f7611\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"92776955c3050bba\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"5e19ea1d489e0bd2\",\"/knowledge-medium/src/data/workspaces.js\":\"b30c13ab4654f8ca\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"70961b0bc19f6338\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"7a5b32bf658bae80\",\"/knowledge-medium/src/editor/atTrigger.js\":\"2925e55515421868\",\"/knowledge-medium/src/editor/autocomplete.js\":\"fd67492141525378\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"18db6a32b8b6248a\",\"/knowledge-medium/src/editor/contentFlush.js\":\"fd4aedd5d709a2b3\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"6908f8ca659bdf65\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"b4ce776591978b37\",\"/knowledge-medium/src/editor/insertImage.js\":\"67855a49e22ef339\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"f239075828e5a453\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"53c95e95f13a1c39\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"2ed6f5c5a1c60cab\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"ab7e6c55082e3fc9\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"259dd313cb1f8f41\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"e74387c297af3cc9\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"5aa8495b5de18313\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"92dbe535a208bbf5\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"8f95f799438645b8\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"85128cf68bb2fd15\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"65e7766f72765b43\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"475a0e54cc584789\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"49431cd3743b1e9d\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"4aa8f69a356cad4f\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"cc17c9336a4b8493\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"39a02882e3545902\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"c5fc347b8e8e1201\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"829e17f3745afcc6\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"9efdb7e3f0549847\",\"/knowledge-medium/src/extensions/core.js\":\"d6cbd62d8520ae89\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"1000229878964c8c\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"70077d6770b9913f\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"ff50f407fbe4995d\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"59aa8143a949f0cc\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"9a69d68319be9aee\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"ebb75baf913418dd\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"c4925505b8d3e106\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"b175a269c38794ca\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"719d4add66079284\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a06cdcdef6f17dac\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"c4153eb434e3b496\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"9a3134d9853d1cf4\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"403b46cca20bdc1c\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"24472343a291426f\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"c6436add61d39077\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"b5d304fb4bd336ad\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"56cc95002a843a67\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"890a63840fcdc8af\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"dbfd74ddd50b39c5\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"39c558748f34ddec\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"318d0c9eb1457121\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"cc1cbbc5ac1e9f6d\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"8e90b19a325f402d\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"2d1afcfa3276d7bb\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"9fd21f5b1b6a3620\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"0cb59bd2fda1b5a8\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"d60242fa917a4c19\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"86f18f1292627c64\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"241c17c4cc9871b2\",\"/knowledge-medium/src/facets/facet.js\":\"e126f88bb9682a29\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"edc06a3818a7eaf4\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"dff348e89dac904d\",\"/knowledge-medium/src/facets/togglable.js\":\"d9585742bd29ac24\",\"/knowledge-medium/src/facets/variantFacet.js\":\"7b4bc4704a12ad75\",\"/knowledge-medium/src/facets/verbFacet.js\":\"abf19bb98d6e97d0\",\"/knowledge-medium/src/hooks/block.js\":\"c36411408a76fbb4\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"bcdc0793f1bd38be\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"9c5d5866e45a2b72\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"766b71945714105d\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"de8ba405dffc1e29\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"a88d8845747ba84c\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"be4e74bc52300dc0\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"0d91eebf71e2b1af\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"79d2d3fee0c8ed3c\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"d29998d0f7c23c12\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"546a6e7956c425f0\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"2a4d261d4a7c7c6a\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"d8a87a505ff086fd\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"b737a2a963dec174\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"56566478d8f270dd\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"534188afa3e4ec50\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"7263c6a618c60f67\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"63f925f48ae7be0b\",\"/knowledge-medium/src/lib/utils.js\":\"7c9e244a9ce6c14d\",\"/knowledge-medium/src/main.js\":\"bc34309f6df3230e\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"1d2b68e73caf35f5\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"155692ac1e2f0802\",\"/knowledge-medium/src/markdown/context.js\":\"56b2f9da662a3cf3\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"6920bb574375dd29\",\"/knowledge-medium/src/markdown/extensions.js\":\"98b96a859a7ab490\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"fd61e83d32ee31a2\",\"/knowledge-medium/src/minimal-editor.js\":\"4647c252169b9663\",\"/knowledge-medium/src/paste/armedCut.js\":\"a1ea2f46b0f96232\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"50ca9a2fc22f5589\",\"/knowledge-medium/src/paste/clipboard.js\":\"996f897dc302adcb\",\"/knowledge-medium/src/paste/decision.js\":\"181a4f680ac03012\",\"/knowledge-medium/src/paste/operations.js\":\"6e98b38a7245f9a3\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"47283679d81cf17b\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"38b026fe5937e011\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0d4001e2228a9ce9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"b13b7f9961f13e7f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"9a1c9f0563adb2b7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"6d8aa324789d3be7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"88d23b5a3ba258f0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"1c46053aa39b2c12\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"b99d77883952aa84\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"e39f14a319a2e96c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e724a8e60ff59eca\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"1495412cbacc2a4b\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"7941fa039c3c8b0b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5225d7b80871a71c\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"23817101d7b2e698\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"1ad22fc3409d7ae7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"bcb7d7fd11848b89\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"3b856bf3d1aab265\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"a01f571bf0c875f5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"ba1924da94f687cc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"6aad5e543eeb9a07\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"2cda2015ec1094d1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"ba8b0a6f7a9d5492\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"b27f32ed34b52f79\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"64ec24048da6b6b2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"f7ff38f5e3f9d1d2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"8d2cbf1220784ab1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"9b456efa1d2f676d\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"072a27e6206614b5\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"6bc54cbcea87aa26\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"1a1e49ea7f33241d\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"399440d0bb7c651d\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"907d909d361df323\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"92843b47042b8e0c\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"e5ad5f5e1f1d27c9\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"1495181f9f0f3260\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"1e716b036cc50e3d\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"3b75925bf1e719bc\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"f5011d391a069a7a\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"7e4bbc112ea00606\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"35dcf6b91ada686f\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"e83b8008fb871286\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"3ab370426a50319a\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"0e3e436059852f92\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"800ef955e0a0456a\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a6936f5ed3c9e40b\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"85fbeeb130f77e57\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"d4dba87b57e3f6f5\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"ffa16a2f23455f5b\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"f1faf12778ce47f0\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"0f9fb615c7ace639\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"598c6c8037d0e50c\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"6ea40e18850afc65\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"1348bdd64fad4fa8\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"a19db8716c9a8197\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"bddc020875524336\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"0d789fc148725bb9\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"ad3f642e6230c598\",\"/knowledge-medium/src/plugins/alias/index.js\":\"085adef969b30c00\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"f543afe037a32055\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"2a2bd8dbbd9506f4\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"7a11ebf8b1794ff0\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"e418b2e15ba6521e\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"9cddb8f6c335741b\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"f1b554ff37fbf0ca\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"6a6b259ab231daab\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"e93eb0f0f70c59c3\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"d6a43532cbff6b2a\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"3a090f903ec32e2b\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"60bfc476f457f481\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"2e0989355b99c221\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"8c5a6e5d8a82a9bf\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"fd321e7bc28c135e\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"bf98181e9c873a63\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"d7e4162b52defa11\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"cae954de60e73881\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"e287c83339a10aab\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"78ad91aaf3c2112a\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"c4386354ad54987e\",\"/knowledge-medium/src/plugins/annotations/ownThreadPicker.js\":\"9c46c75267e8f764\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"00823bbe89dba050\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"a89d30523fd3e466\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"161a8868eeb67144\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"572662fd53adbe3a\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"9ccee4908c915181\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"59592872c4c6ac1a\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"3e9b51fc18969526\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"52f80ab260583c60\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"43d59b1dadf90383\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"95992fbdb7aa6657\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"a66f6e46693a4f56\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"967ae411ac563d87\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"9a6d87500628ab18\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"e8a368bcafd7e6c5\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"2ef825b106659960\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"eeffd658b4488a4f\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"fa4837d350695937\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"66a62c9ba2eff09f\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"15f3227e4d83ef53\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"3e972bd32e1740bc\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"9f09a75796f9a35a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"43a9354663dba5c6\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"432b65dee7a1e2dd\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"a9c5dd7bada3ca2f\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"89935ab99c6aa843\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"9ebbbce4e6d3da8e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"625dabf724ac4edc\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"be91f1020b3d8d4b\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"201a1eaaf72f55ce\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"7b31df4807f5c3b0\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"79a1a73d39ad258a\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"11221bc10ec874e5\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"14b6a9ba4ad05e1a\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"c08c1ed3f9f03d3c\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"92a8e9fa0f7072a7\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"8a1093f72c60015d\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"258c65edcad90556\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"bb30d4bd379525f1\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"23d8314831490dff\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"e368c6f7f3a38aee\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"45e7c89a03b5e9ea\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"1482a720c0d34325\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"4f5142095a51abca\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"65b498c3548e16ba\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"49193f7c5842419a\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"e9e5ef21a30de041\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"3aa3e0e7ff2ac0fa\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"a5f6741c368255e8\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"a777f1994bc35532\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"9ab5d34ccf5ff5e3\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"bfa66c42b488ead9\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"bb058768472c06a7\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"a1e80b716c4c235c\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"45b49114862611af\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"d99eda06053e52ac\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"bb6d640cd7278b6e\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"8bac25502b137b13\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"f7fd5a90b3be3da2\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"d3622d520ce0c2ea\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"44ba5212f69c187e\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"5d33ab80c81dd32f\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"cf686265eda1a616\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"931e2249b1ddfe0c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"67c7ce3898947474\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"010c030998aea895\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"ea27eb1bf9390c93\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d8372c133f4f8ccb\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"012e257dd2f67a0d\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d3a92c41e1c2d09e\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"0a9708cf21608c53\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"a56645de09fe4f5a\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"389d59d35928eb75\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"2659b6ae5c65d49c\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"eee42b0b26ea4246\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"d04cb34f0d32ec12\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"2999225003ffdaed\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"524b009040c31d69\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"53fbedf6ca71f03f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"d4c56bd29d610ab0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"5ca86d3c5688a548\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"fef1c97a52cbb86b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"4e8abaf9cc33b4a6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"e5c9bd4dbb6e0cb4\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"8da7fab78ae1c44b\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"1b79d63569773955\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"bd1301f16001bed2\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"35181e43dbe3d5cb\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"7eaf094b8e7e572f\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"52b126a4f6e903e2\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"edb4526d11924ba5\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"5b26d04f47fc9d8e\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"644897145a398bfa\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6d433b71d4366ded\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"78adee2b8e42cf2a\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"3351c3db170cfb30\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"85916dd7b66faa50\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"02571e3d63368fd5\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"4042f1a4372fc87a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"c3ca3bd83a7ec432\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"5a149a69f13dae04\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"e3d92c4ee31e8e2e\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"a06e3d17949b26dd\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"215c40f4c2d89c4f\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"e9e209236a7a9a9b\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"d60d53d5ae485685\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"1b390b70c14620f4\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"f6cd94559475570d\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"42dfc7006617feaf\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"bc91e5fcf7d1300f\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"8d6d2f441557052a\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"2f0918da0877baa2\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"0fe9fbbf65254e7a\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"0e455d86b1fb3d2f\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"8def89e9496d4ac7\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"3cd9c108e703f756\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"e63f8b9412905ff2\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"823461df3c568a7f\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"ff104c84b3b960d7\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"6dbbefd88edb7dc6\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"1a4aceb26994a4a4\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"69a26fe7958e9332\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"46b4d0fab6683cba\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"10cf3720a2e24a38\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"7d5fcb236ef31b12\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"4215498b20ebd942\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"2279e4f8e2be62b9\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"165717939ee4785b\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"f91c2d017818413e\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"d5da85f6fedefb6d\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"784d1ae3bdf57944\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"e7e133570045687d\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"9f5f01888655fff6\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"71a01ce95c9842d7\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"ebe7adfdf4280f86\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"f932d4bc3bee5da6\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"d9c92227a063a166\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"1afacf1645bbc114\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"3ebaaf5c14fe78e4\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"3ab92e213d264cc5\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"c8de9fa7f489c31b\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"d02fe9c924f8473e\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"97fd7a22ad0e3654\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"bf7a2d1cd7f10492\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"42461c65a5797785\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"c43bc5e83ecec0c2\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"18d43459203de78c\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"5a201a3c521619e1\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"b897a487d501da7a\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"debf98d540e47388\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"9d0907a8998cd2ad\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"98d957ee3ce4a29e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"2685416c94199c32\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"51ddc13baae9d2c3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"d36c43abf41eb3a5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"62a63c922515b887\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"d3d792031f8aeff4\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"db4bed0411943ec3\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"97d8ac636d21260f\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"929dd5ed56fa6d3a\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"9df8f743bf573a2c\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"b50a7ca3d05914f4\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"52a1c7d7a4ca12ee\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0d6a15bbba092862\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"ac54e6ec16c66512\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"333d8045e5ec9ec6\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"7b7aecc14765dcc3\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"b2d33b099615fd93\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"17c10f740bec3f1d\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"73a9fce6aa81495b\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"64c0324ec21690ed\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"8d28dbd947e153fe\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"3d40468ee2910fac\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"9f864ec03cae362a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"f9931ed95010cd30\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"99cacf943c7b056b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"d1dcb125ce397145\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"c9e68333b77f733f\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"011d5af57d660e75\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"d13398b1b990728b\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"9f489ee54ce5d840\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"6c6a9e7b9da6b45b\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"034ff77c154b15d8\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"17179e9f712a7b18\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"9877fa513758ccc8\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"acdc6f07c1a8dbcd\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"03c2430cc6a345e1\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"ca12e15d02509b4e\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"b6b28cc2e75db2b9\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ec5b31b298b7e23b\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"ae3535bce110a246\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"efd914f6dbc1c6af\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"70d61cad67ac1c2a\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"33ad78714ae073be\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"fb02d298a160675a\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"b279262fd2266830\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"1e4a628686ba5e48\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"10c60b5e1d7660cb\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"33cf6c2ebf1ba8e5\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"84b97f7f8b62a21a\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"1c5b33977eeac5ab\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"e91d09895cba9966\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"5b81f397e9e32525\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"89ae882ac36b2e21\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"101240701aa1b1ce\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"a33b71a1e9afca5e\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"42dbf92ec69138a9\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"b0dfe13c5d0f205b\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"12768ccacc3a3c7e\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"cd13caca4644d428\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"aa412c36d81e8e01\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"60c96bbc8b64807d\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"fcd64e6654d2c136\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"4230e7c0249c4c25\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"9f93fb20538d3ddb\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"5d48d567f92dde6a\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"5c0eb69277de196d\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"3a48aa616c34358c\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"ee380a864d09aad2\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"a698278c1bace941\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"5cb2b4eac2dfb584\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"a7d394257fc4ae67\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"32b6c2af60dbaa01\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"534a5e7c7befb845\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"7dd3c8b688d22e63\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"54d63870ca7a96c4\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"15bdb7fd13d2c15a\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"03bdcb5da11fed86\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"46789d09c19f8431\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"469adc93cb28e1db\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"93af8e664f05a46d\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"2e924c23feab97d1\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"5a74658192b0178a\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"112ed0eeeb5c7c89\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"826c41eef864af44\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ada043957261118a\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"1caa1c751a3d87bc\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"98ca4af85ccd8a2c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"e7a58b394d8a28da\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"17f30226e154bbd4\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"8e1f9ab4207a1284\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"c73f1de56c2cacd7\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"97280c4c0d677638\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"232f2b21ec3edf6e\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"c4e60e8eed3ad5e3\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"d2af4a4e41c8e36f\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"91c87ea06de50ffb\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"c22c5bcfe1131f1f\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"6bb06714f4b85860\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"f2ff3557141c7d7c\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"fcc73924aef2806c\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"9236fcdd7fd72097\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"9f1e529c4bbf5264\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"0a38b7fb72f5460d\",\"/knowledge-medium/src/plugins/geo/index.js\":\"cc4499b3526df7c1\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"9f0ff95e0dba0129\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"87accfd0e2650aa1\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"a2943d8bd98c863a\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"f55c51d64c86709c\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"886976fdf6eb54d8\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"c564b1feab505f86\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"91994e99dd25e66b\",\"/knowledge-medium/src/plugins/geo/query.js\":\"d160b8c5a3b07a5e\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"6b4fbd3427c24763\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"2205770b06ac4b9c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"282bd457edf3a209\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"cc2759b90fd626f6\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"b4e3ba8a3942bc69\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"b96d218ec8735466\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"c93960469ee0f7f5\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"e6861fb1beb333c8\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"817b4e5fd0ab5709\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"939456270128c9c1\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"20434405ddce1fcb\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"5aa11867f2730617\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"67c5b8f353472681\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"ce36625d0e63031e\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"6c56ed1272b554dd\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"21da3f4ede376333\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"ffa3ecff2901e6d6\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"99ee4c741c7fedd0\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"0803b5c8673fb2de\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"ab4a090257189cbe\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"c7629c4a6bc72a5b\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"4da9397d2e9fa2be\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"9ab8d0813ce6dbac\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"21712da45c94ada1\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"4c61c1829380f325\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"365829dbcd1974b1\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"36a268b64ee3b38b\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"418c2d07b2f926e5\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"333d25755f4e3c53\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"c2c57da85c0134ac\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"6d89cd90d0efeb34\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"bd56bc536d0d56c5\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"fc42ef30f82ab710\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"22c41e7232d307d8\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"4275835c6d35803d\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"d149dcdb243da80b\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"3f16bb11f33b9d2e\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"7464af2e0911fb71\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"118451a5e359fc70\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"6e2d8f51850884df\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"677fc4953bb1c8bf\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"1c38f8f059dbca0b\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"b3f2d9abe0f4ebc8\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"5b7c52f57ba14fc7\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"9db763f463216cac\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"e14b6a6388322f7d\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"4bff44e77f0d606f\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"5e28955345116491\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"da750af34a5ab8d6\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"ddbe74ffe4b286d4\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"48fa7e7f93638238\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"fa3f626bcbc5af73\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"ca44defa19f2ef27\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"dbae3aa86e560b9f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"1b0d6724e07355fa\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"c074137278122fd3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"430e1a72b5799a13\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"1845b661a308b79f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"04aff7f30daa5123\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ddbd8cae253fcfc3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"fc299250649705a2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"382175486b2dfab6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"dfb94c907a8e4a86\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"e91b1d962180004f\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e66aad04a1da099f\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"afd6e55405f2f12f\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"743deb476bf3efd5\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"6da4eed34e2b8358\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"c477145ee3ae9c7a\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"c309b0cf8e28265c\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"0a41675c37219640\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"89957f8ae772fba5\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"44f45f96e7c02bff\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"a54070b3d360b84e\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"96d3c7aaf6f0aaeb\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"c1e6a56b0564f04c\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"199cfc1b488baaff\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"a72a14b812b027ac\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"60de26408402b779\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"6d4e609eec4925c8\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"ce8f9d01a0b47d29\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"caede78ffa5fae95\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"50e37da4adce2eb8\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"5829f2e4f7b97dc8\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"87099364d128fffe\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"43c9f2db26d8ee91\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"b914ba6b61b35b35\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"5c2251efd4bc8a53\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"fc387897cb0c63f3\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"c391a8396b790336\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"f26160679b3a5162\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"9190bf8b2283078b\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"91f8988acfe12a26\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"87ff4eabdfd0b669\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"b580dfbb2c7b6847\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"a626cd4f3401b012\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"0068cf66b547f823\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"504abc294587741f\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"8ff979a983cae754\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"2763ee7097ee3e3a\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"f2e81fe5265b3e17\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f9869c05ab677a83\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"f4d7f8787b28acda\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"c4fddc9a121bea5d\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"4b17da866dd79a33\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"9b02533a5b8e040a\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"fc31f9ce3c411cd6\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"c256667f03c0778c\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"27bf03bddc57b5af\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"3dc60e1ee134560b\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"4f237ec158c37ca1\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"7386e84db4493827\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"9cd2923ab3b410a9\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"6995ed075a9e836a\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"2d8e38128a4d0ce4\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"35cb344660506cae\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"c0d0a3f7c649628b\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"6a6cfcc6f17231f4\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"19f3cdbe197bd27e\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"fa19375721694449\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"33c53170f2b810c0\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"2ef7e10b7d2a0f01\",\"/knowledge-medium/src/plugins/recents/index.js\":\"91c5873fb7794097\",\"/knowledge-medium/src/plugins/recents/target.js\":\"b38aa09502630b28\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"e0e1fde65ba27def\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"5f88cb557ac20e88\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"0a00f7898fa7d104\",\"/knowledge-medium/src/plugins/references/index.js\":\"af7c6d1508e51eb4\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"b3473924cd7ca010\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"ba0d5cd9eef14aed\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"352fd7f36adfacd0\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"3f7cebfb5adbd50d\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9a46c0733ce88040\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"d9a063ca3347c2d4\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"f2e4876ec2bd5ae3\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"58155e62d4421220\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"8eeb7065bbb64bb2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"c1d74b849decf616\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"c83799bfaea57c0d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"fc091bfd538f2265\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"37c537bba0665aeb\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"8dd0dcb4001d9de1\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"9c5951f030c5ed28\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"80f258720a1d16f8\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"76d60c8de44b3ecc\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"1c97bb4a2dca3f96\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"10369e9ce45fd1da\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"56a2f5aeb2c5c4db\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"7f0ff68c125f8f3a\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"0509ca59a374bd9f\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"1ca24f3f54af8400\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"2148e253a0e0873c\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"8903a05753231880\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"8448e6c2df78a550\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"87d9488114c599c9\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"df5adb3e7cc2c906\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"1f8fb5476ac3907d\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"01c298028d1baa96\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"e5dcd52d5f5521db\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"833bb23b4a50e4c1\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"96f653958f605210\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"2e58caf0ee5a26ac\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"ef79571b0f018440\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"592229dc96b09f5e\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"f8f231b9c5823578\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"6e851d925a1ae7ee\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"f24ef5070f43a54c\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"c9477ce10b2e3b94\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"0629b0ee5c3cbed2\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"aeefb6f751422dd8\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"539d39480027ab24\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"c31c52d513f61570\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"9f8b017c6fe082c1\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"efca3399f2b6f5ae\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"036000303a5a6679\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"8a7619d2dd0b8500\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"fcff62d7abba116e\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"85392b177b338ebf\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"5885270bc751d420\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"74464b24efde32b4\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"23f276f02641d785\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"fc594425c1acda85\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"db63e81c9359de23\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"f76bb8225344602d\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"e0c6afd0ab92b6b6\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"da7d30545987e872\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"f12788d4384b6981\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a9c213afae38387b\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"4d700b0320c37c4a\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"681731b27a179c47\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"6e53e50054b3e5ef\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"cb95f220b6bebd6e\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"4efb916a9f7088ca\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"c9111cd0e2aa1050\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"ddcab6fc418a7fd0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"8103ba21fecbcb10\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"6c0a97756d89d278\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"213a2dc3849ff70f\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"1b8f576e79a628dd\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"be440bf1eee22a25\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"582152308e53bcaf\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9c97a8722e39b736\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"120aeac031dce28a\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"05315c5c7985ffed\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"5b863fb515fc2df9\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"08d8b32bbc9f7402\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"a9db0fb11a3be748\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"bf8c37fe1bd99891\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"2b0c4844a88eaad3\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"0f1333e5d9734f5f\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"23a73e6f47ec2c1d\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"36dbcdefe8310e0c\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"963834b51e15b0e8\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"bce988d7d259973d\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"9f4409f3cb021647\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"16054abfda449cef\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"01506e0cf7a79a67\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"40967bf30df91def\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"31aa706be38967ef\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"6383b1b6fe4b5ded\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"d4d8663d289aaf63\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"b76d6c97bd136225\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"a6789d28edb82601\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"5b025254676b38ec\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"7ba8e41725af116a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"69da0b57e33c0bd2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"dd9b77e4bfd4efdf\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"8298b2315a39e665\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"958110f5763aed38\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"23628de7d414bb51\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"c71d421d3fea879b\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"9a9e56ecfa606350\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"28ebd28ee03f0c4e\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"ba653952caf3fa86\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"36c708ce1b3cb37b\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"864d93ac5f65d527\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"5ba971b0f10b1fc9\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"787125ee9b296a4c\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"56e898a16c529b8c\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"a80757f0965de5a1\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"61c6544e5c54f6d8\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"e769123d81a8b288\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"e934616497e21fb8\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"e5915fb79022080a\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"200c796f6fa06c83\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"bdbdcfc369d5a2f6\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"37c03421e78efe4d\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"4fb6718f96bedb90\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"295f8dff84cddcad\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"7ab3b20cc8c7a53e\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"cc7274788fcba460\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"2a17eb4599eadeb3\",\"/knowledge-medium/src/plugins/tables/index.js\":\"83510e7e9dc73788\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"f7eac440f30ec041\",\"/knowledge-medium/src/plugins/tables/model.js\":\"d995e0256cb03bec\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"3b2c3f56bfc817bf\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"7cf1f7e1a70875e5\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"1b3ef6ceeb6c99f8\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"f51463bd9304d097\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"7aa64dd8264ba211\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"abc82445d4546051\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"6988e83c32466b8e\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"491e125c65109364\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"578a3afcc330aa0c\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"d6333fb87ab24483\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"cf5e10a0eb0938d8\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"167565e2dcd3bb9c\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"6b6ed87cc3dc8dc7\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"3a9ebd674f51e905\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"5207891209c9d196\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"47c5de3c438fa9b5\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"1e5e20881a5fb03c\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"02264959c31c74d3\",\"/knowledge-medium/src/plugins/todo/index.js\":\"f7db83586c04a4fe\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"79fa2063f192bfb3\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"2f737ffa2fe72dd1\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"c35267bb4f06399e\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"47b0f5c1775ef6c3\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"5f981409a0f218b6\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"73eaa1cd52cdf406\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"014565f0ea9a6929\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"3f00c4e7c32beb39\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"7cb8854d132bc55e\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"8a3277d76251b814\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"9db026667f58854e\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"4349fead650c3c61\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"4072da515d43e1fd\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"0ed984d0afd9dba5\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"8ea8844bf13e7ef5\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"f5da6ee6b5921d25\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"c9294a57379b552f\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"c32cc3f09a69c712\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"7bd0bce1ccc02365\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"9a20894df91d03c9\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"56bd1814f5158497\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"7a41d3b8d48a2f99\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"29ca2f37f729eff4\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"a8e40a9ccd9c681f\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"4a7d5b1ea708abda\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"fcc50824905b08d1\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"c8eea7bfbd38f0e4\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"84c923ed90a7ef0e\",\"/knowledge-medium/src/registerServiceWorker.js\":\"26b6c5451efbf86c\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"c8eaa4c648b6c831\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"eb9ab07b954e5208\",\"/knowledge-medium/src/services/authStorage.js\":\"e405a59307126448\",\"/knowledge-medium/src/services/powersync.js\":\"ff41c4e1b564ab32\",\"/knowledge-medium/src/services/supabase.js\":\"93a5a5bb8ae12370\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"cf0608f4e5b5e3d7\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"a21bbfc629f93064\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"21918320aea70e5c\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"674b66ca4f40da74\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"503233d38edecc43\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"17524794cc1668a3\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"0cd04cc7348f50eb\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"fb8a054fbdd8fcc1\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"6ed4b08c1cbbb3d8\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"b0305f42c0102143\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"0f88d328e7736dd0\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"3f13ab52cf657162\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"22558ec71154ad29\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"a8eccb428e4e0ced\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"bee5497c54143b8d\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"493a3a8c60f79660\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"032d750f17257b08\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"237b43379da2b177\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"28e9e94c8c1398c2\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"7c5332abea97c9e6\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"d330903d943e2058\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"8686cc1116c16306\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"2fe147f8202e1785\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"8589f15f71047cd4\",\"/knowledge-medium/src/shortcuts/types.js\":\"9a29e5d0c69b3ec8\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"9664b1ad32aa19e7\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"2c8d4ec245da0dd1\",\"/knowledge-medium/src/shortcuts/utils.js\":\"32a039015da80401\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"034e524786ef403a\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"ce1b58b266566e3e\",\"/knowledge-medium/src/sync/byteTransform.js\":\"458a83acf961c53f\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"754ac9dc44d8998e\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"1f58b7c6dde11f6a\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"f2ac5e6f12908350\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"c6350424732f4544\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"17d455ac3c0e88c9\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"263a5b79fba6beae\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"d35156241f0fa6cf\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"d161e3e616e1a00f\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"de6c674195f824a0\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"b8a43b63fca48898\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"214c7779a136d5f9\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"90a9c3c9a00c3ecd\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"40a8507264ecc4e2\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"5ba13f7b41ba7fbb\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"707cbd53e41c6912\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"e3bab210f9c3a38e\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"de32120cef402137\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"a7fa03d41cbecdd1\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"b4d7435e0a4d451f\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"8c50e198e8b85f70\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"d9d1567e6139f51b\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"dc0dded2482d9c4e\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"bdf3d6cc7e570694\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"9fa838514a09a5aa\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"afccee5543a24f4d\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"37d321e90db71fe0\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"994d033515223b76\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"577a6d4de4c86262\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"d488a206d8203438\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"1f94f09f75d94c10\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"66ba78c2f875e3e3\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"b4c8d72b44907077\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"7405ffb021f846e5\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"0531af88ad4f1898\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"4671bc278a3c8a63\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"227f9f4eb580ed2a\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"8f91554a674c7e33\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"77b0898d1550e89c\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e0ac921440b3e315\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"147250f3c8b7b5fc\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"d34cf227ab7e4b26\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"932244ea353c6e6d\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"dd197f6274b0585e\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"8250de85ba00f1c4\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"c1a2729b525d20df\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"10d1e74115203564\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"a304b58e2ee5d911\",\"/knowledge-medium/src/sync/transform.js\":\"8d9bee70fab662ab\",\"/knowledge-medium/src/themeBootDefaults.js\":\"5b07195e7f09ac39\",\"/knowledge-medium/src/types.js\":\"208b6e355c5c60a0\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"ad2dcb936be99d1d\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"7273c059b1b51c43\",\"/knowledge-medium/src/utils/array.js\":\"dd5d207a2ded74ae\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"d3195f2bb6005fb7\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"bd420befc826bcce\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"c3676789619993b7\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"d0b2c91905d12a4a\",\"/knowledge-medium/src/utils/callbackSet.js\":\"5d2a20a7a07fb5ff\",\"/knowledge-medium/src/utils/clientId.js\":\"d823c79fa0adcaa7\",\"/knowledge-medium/src/utils/codemirror.js\":\"81a093b4b989c185\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"96da94ce4ed61f7c\",\"/knowledge-medium/src/utils/copy.js\":\"e488ead94608e429\",\"/knowledge-medium/src/utils/dailyPage.js\":\"6ed389ea9e2cfb11\",\"/knowledge-medium/src/utils/dbForensics.js\":\"9fd3c74b0dbefa23\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"9fcfc7e8cca6f7f5\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"70f05b2223a7bc03\",\"/knowledge-medium/src/utils/dialogs.js\":\"cb2c76e0aaee096f\",\"/knowledge-medium/src/utils/dom.js\":\"522e86a9e5e2e8af\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"7bdf54ea1c469e70\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"e616794a5fd7fd6e\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"87f9123db2b11faa\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"0c88ed1a409fc479\",\"/knowledge-medium/src/utils/flipSlide.js\":\"1bb7ba052753cbc5\",\"/knowledge-medium/src/utils/fnv1a.js\":\"39834339f709058c\",\"/knowledge-medium/src/utils/formatBytes.js\":\"2b53f4f26e1f30c9\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"be227d02f45c8779\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"a69a88ad814b2d8d\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"cbf1edacb76cc759\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"19a54150e0d69975\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"1b433c2694cd93bc\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"1787aa6810994eab\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"63d1728e056e1e1c\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"4ba76d6396b3a9bf\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"97a93e18be6096ed\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"f3dbde227ca26a8d\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"1709cedb5642bce4\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"cefd53d4434182ce\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"1b705971c12664d2\",\"/knowledge-medium/src/utils/markdownParser.js\":\"fd02d0fd64393c0a\",\"/knowledge-medium/src/utils/memoize.js\":\"a65214b8d7334d29\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"d149ada23a264e2b\",\"/knowledge-medium/src/utils/nameList.js\":\"c24a3610a96b1dac\",\"/knowledge-medium/src/utils/navigation.js\":\"66380d8c1360b8cc\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"1225e5818329130f\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"a296563dc212eb79\",\"/knowledge-medium/src/utils/panelClearance.js\":\"823a71ebefdb3caa\",\"/knowledge-medium/src/utils/panelHistory.js\":\"2cbf63f447a3edcc\",\"/knowledge-medium/src/utils/panelLanes.js\":\"2fcdc12fdbaeb244\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"cd3907abeafb3d8c\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"2e9ab43fef4aaf08\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"671bf2430f77e983\",\"/knowledge-medium/src/utils/platform.js\":\"84443f0088f5862d\",\"/knowledge-medium/src/utils/pluralize.js\":\"a8708c03b179d744\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"1ab954fd28115c47\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"22a0f6c09fee7d7e\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"b0c544a4fab79b2e\",\"/knowledge-medium/src/utils/react.js\":\"25f6bf025f2e4fb5\",\"/knowledge-medium/src/utils/relativeDate.js\":\"f00e3eb5ff2de456\",\"/knowledge-medium/src/utils/relativeTime.js\":\"e37717de9020d102\",\"/knowledge-medium/src/utils/renderScope.js\":\"a69c5127b13495a1\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"c79a0219f55f81af\",\"/knowledge-medium/src/utils/routing.js\":\"ad43b8ac2d79f580\",\"/knowledge-medium/src/utils/safeMode.js\":\"eb7aaa07d38f1b48\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"23e7ea2a10ee4751\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"1296054907e00ebe\",\"/knowledge-medium/src/utils/selection.js\":\"b89068ecd1b0bc92\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"712d7d71832eb7db\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"4004c8b8cded5f64\",\"/knowledge-medium/src/utils/state.js\":\"52cd986af1d8b404\",\"/knowledge-medium/src/utils/string.js\":\"bb686fb59730a7bf\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"5ca5c66809f13b79\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"3d754bbacb87632c\",\"/knowledge-medium/src/utils/toast.js\":\"779f529a76500544\",\"/knowledge-medium/src/utils/toggleStore.js\":\"c1b7ab9ea8e94e44\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"a84046d009bb232d\",\"/knowledge-medium/src/utils/userActivity.js\":\"6fbef7f31f0b7e6b\",\"/knowledge-medium/src/utils/viewTransition.js\":\"ef9eb39f4e6eabf3\",\"/knowledge-medium/src/utils/viewport.js\":\"97deeba8737b8b28\",\"/knowledge-medium/src/utils/webLock.js\":\"da34992731cf99cc\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"839e6606ad0b8125\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"de24930de5df2376\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"6df34cdf0201de66\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"8e833d13148b6202\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"ec1bfbe7e14a239e\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"4633d42fb7b99490\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"54d70fa99d7dd911\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"55061bb721bcb203\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"997368acd2b341e1\",\"/knowledge-medium/src/vendor/react-dom.js\":\"793aaf115e316e4c\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"19f84519b022d492\",\"/knowledge-medium/src/vendor/react.js\":\"a4f4e9dee5108c39\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

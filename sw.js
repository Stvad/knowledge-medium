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
		buildId: "e2c14c646f7f-16ae3830",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"2c0440db42cd6c61\",\"/knowledge-medium/index.html\":\"2c0440db42cd6c61\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CH3jEI9l.js\":\"85a2214be9671767\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"ac36703b2118c031\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DBaw-wMi.js\":\"05a880f74eed9c9c\",\"/knowledge-medium/chunks/FacadeVFS-K5VDTPjX.js\":\"225ce63add461cf0\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Dg-xTLYx.js\":\"6c5c4a4bf0b4dd46\",\"/knowledge-medium/chunks/MemoryVFS-CK7erhoJ.js\":\"a59f688b5a4df916\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BVzlOBEK.js\":\"f3cc9b41bc550250\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-8w_Lv1_h.js\":\"1de3e4100aaf1ee9\",\"/knowledge-medium/chunks/Preview-CGFwKRdn.js\":\"67b504c3828ecd16\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-CY6Mgg4N.js\":\"adcd621a8d84c086\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-CdPQIhws.js\":\"3e569b83a11e0186\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-ZB-w3dim.js\":\"402f6075401aabb9\",\"/knowledge-medium/chunks/freezeExtensionImports-Da1wR2v6.js\":\"89b13ea10b9a2f90\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-8aOi_CR0.js\":\"28212448262680d1\",\"/knowledge-medium/chunks/react-BA3iThAF.js\":\"d5a90e36eac59e44\",\"/knowledge-medium/chunks/react-BTbewGts.js\":\"9294fed519e47fd7\",\"/knowledge-medium/chunks/react-CIbEeKq2.js\":\"12ec26876e44ee4d\",\"/knowledge-medium/chunks/react-CTy0E_T2.js\":\"0b26664dfa4f3e94\",\"/knowledge-medium/chunks/react-CqBy4wyK.js\":\"531a04531db5ea01\",\"/knowledge-medium/chunks/react-D-vvSkR8.js\":\"241c87f218fa8d04\",\"/knowledge-medium/chunks/react-alat4gS6.js\":\"d8858daec8c12f39\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-f3GYg5Pd.js\":\"b30deeeb8ff6a009\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CGUE6q3d.js\":\"8b460c6b7aff0e17\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DlimSqCT.js\":\"4c6751b89c16562b\",\"/knowledge-medium/chunks/server.browser-BfI-HIP3.js\":\"1876f9d3bddbb2e0\",\"/knowledge-medium/chunks/textarea-0xJZprSj.js\":\"ef4861c89b6eb15b\",\"/knowledge-medium/chunks/ui-K7NKj9tl.js\":\"8a49df466b37749e\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"17f83b4c85cd61c6\",\"/knowledge-medium/src/appUpdate.js\":\"fe351ff8f3008975\",\"/knowledge-medium/src/appVersion.js\":\"7de024d854c87149\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"4c492f1a1e787469\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"0fed01f3f2543cd9\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"826df886aaeec0e3\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"6d4c551b53431d0a\",\"/knowledge-medium/src/components/BlockComponent.js\":\"3996ebacd9c61f19\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"e3142eca5ad75b00\",\"/knowledge-medium/src/components/BlockEditor.js\":\"27e44ae14a3654cf\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"8313ff4190347529\",\"/knowledge-medium/src/components/BlockProperties.js\":\"8e95d31faf4e869c\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"a7dc46971932d9bb\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"10bdaa2bdbeb8c3d\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"585575d03c71c3b7\",\"/knowledge-medium/src/components/DividerHandle.js\":\"2adaa6aa34934187\",\"/knowledge-medium/src/components/DraftEditor.js\":\"cbe50a446179e729\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"6e482fcf658d8b23\",\"/knowledge-medium/src/components/GutterPill.js\":\"71922149d2193cdb\",\"/knowledge-medium/src/components/Header.js\":\"45d8711b78cf1384\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"50c3ea1b739dcab9\",\"/knowledge-medium/src/components/Login.js\":\"050cb74f5ce73ecf\",\"/knowledge-medium/src/components/SourceReview.js\":\"89ee24fe65243960\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"f88208c32f3ad8d3\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"5dc7517015951ec3\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"e986f3fe43da76be\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"04f4496a5c99b78b\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8321d60c4c9445da\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f8b87f501c3c498d\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"3615562e1dde79a7\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"58dcaf3d3ae37bb7\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"d4a4340ad5c2dce8\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"c6473667ed449da9\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"8a7d2790c3a8d17a\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"c22db9791b7044d3\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"38d0b9981060accb\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"095ca24a942023a5\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"c9e0e3e3ad0e2f49\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"5c204c8a17593ac4\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"8ac02e38c7e26edc\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"778c3a28d2d13dfc\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"7af41b5bdb263002\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"5c0760dfae256b2c\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"0c3f1c63d8fd8a16\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"5e24b5870aefbfca\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"994c59dbc03041b5\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"ded5c02288e16cee\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"98f627d79b8f4b51\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"37dd8e63be0c1b35\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"95d8e88f3214c67a\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"b013b4ce9299f373\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"14667c54ba8fce9e\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"25068ee837eceb7b\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"5f5f4013879d71d7\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"e83ad4517cee2831\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"1cb7a547c5955a59\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"5ec422c2daaedf5b\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"80cccb4b55b1e0ec\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"963b06022774fe35\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"8378462d48494a31\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"63fb4673456b1f3b\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"323fc1839e69b9e8\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"8c5fa266c0d446f8\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"e59344d00bb250ca\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"16f0437ac35ee060\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"109c9460cf2f698d\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"d77696f9d7a9a74c\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"8688b5465d31cece\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"9a8b119aa3bb727e\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"5e5b2b08d2d45fee\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"0859501d20e727ac\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"90186e6d84c6ce84\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"51adebc44bf7e892\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"87cf0ab7ba76ef61\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"ec8aaca5ea3c6960\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"fcb9700016a1a35b\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"b762f0ecbe7a0556\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"6b2736a9fd2c3c40\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"2472740dba054a1a\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"69c50cfa82e7b3e7\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"81167ecb78b419fb\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"e780a3302c3d9229\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"b9d3c97212a4c1d7\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"2b39e5a1d171de4f\",\"/knowledge-medium/src/components/ui/button.js\":\"3e9fac02635c1605\",\"/knowledge-medium/src/components/ui/card.js\":\"22d99632e9f1237a\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"899235f9958a0277\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"45e19dafbd6e8191\",\"/knowledge-medium/src/components/ui/command.js\":\"b98989b21fd34134\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"75c44c7e4a7e82de\",\"/knowledge-medium/src/components/ui/dialog.js\":\"ef50e39b86395f7c\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"6d989f688534e81b\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"fa674fe43068f887\",\"/knowledge-medium/src/components/ui/index.js\":\"45d50a544e6b8f0f\",\"/knowledge-medium/src/components/ui/input.js\":\"88271eec7407bda9\",\"/knowledge-medium/src/components/ui/kbd.js\":\"1d32bea2b7db392f\",\"/knowledge-medium/src/components/ui/label.js\":\"51545e8d57261192\",\"/knowledge-medium/src/components/ui/textarea.js\":\"f965c78bfc1d9d7e\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"bea1138685078cff\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"ab44c69007e492e3\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"c1bb4d04c2bfd641\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"dd21d6c92f2c9c9c\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"3e18221c7c589ad7\",\"/knowledge-medium/src/components/util/error.js\":\"b65731b8e1613878\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"8a71a3db403b1df3\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"1b4c58c0726c484e\",\"/knowledge-medium/src/components/util/suspense.js\":\"e498cbd068de26b0\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"a779244d08f6250a\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"06815972ef4da115\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"65bd705fb6be3ea2\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"68a50435ef4e8f78\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"552301859bcf90cf\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"a216f5eee2b64ec5\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"0fed25ba9c0ff741\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"d4dc2b9d78092094\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"fea227573b596381\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"5dc7af3c04c76f32\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"eef47c98386a76ec\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"3eb5731e654f7b98\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"e3460c9293140cdb\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"b9a54b6bca2bca43\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"c85b164dd30a9279\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"9d9b59ff06c62065\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"e3d54f352e30309d\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"f6bd4c26fd4d5e89\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"dc44b7635655434c\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"557ae36dae79c924\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"bd4d5d29b759dc11\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"b5e98de3e113ba34\",\"/knowledge-medium/src/context/block.js\":\"cec74a1f3322fe07\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"a43888aa950e1726\",\"/knowledge-medium/src/context/panelControls.js\":\"463e52f958afdd24\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"068a1862841a3967\",\"/knowledge-medium/src/context/repo.js\":\"7d725e01a25f1042\",\"/knowledge-medium/src/data/aliasClaim.js\":\"19d49161abd9c67a\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"c6a3b9954ca4240c\",\"/knowledge-medium/src/data/api/blockData.js\":\"2a41b914dd083add\",\"/knowledge-medium/src/data/api/blockType.js\":\"bb7d748c31bf7ae5\",\"/knowledge-medium/src/data/api/changeScope.js\":\"fca9888af942d1d6\",\"/knowledge-medium/src/data/api/codecs.js\":\"25ddd5d2085432ee\",\"/knowledge-medium/src/data/api/derivedData.js\":\"aea0f81dbbeff2a0\",\"/knowledge-medium/src/data/api/errors.js\":\"e8bd0a2f452f8c8f\",\"/knowledge-medium/src/data/api/events.js\":\"d44f796616ab108c\",\"/knowledge-medium/src/data/api/handle.js\":\"8a335e37fba96e58\",\"/knowledge-medium/src/data/api/index.js\":\"150c2a1a5b837b73\",\"/knowledge-medium/src/data/api/mutator.js\":\"7ea36ae4389b5d68\",\"/knowledge-medium/src/data/api/processor.js\":\"6e2e0274e630f0b0\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"8fa60ec987ff25bf\",\"/knowledge-medium/src/data/api/query.js\":\"9894192fa854e1a7\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"2e4f33e65e63562b\",\"/knowledge-medium/src/data/api/schema.js\":\"8a335e37fba96e58\",\"/knowledge-medium/src/data/api/tx.js\":\"8a335e37fba96e58\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"1e440ff2596a40d6\",\"/knowledge-medium/src/data/api/user.js\":\"760d051924a26deb\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"1fe3d645ec381a0e\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"cfef97ae19b31df6\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"426c8ae5110d09fb\",\"/knowledge-medium/src/data/block.js\":\"c81bdf6f129a1bbe\",\"/knowledge-medium/src/data/blockCache.js\":\"5cbf718774d7626c\",\"/knowledge-medium/src/data/blockId.js\":\"97179d9ae13cee3b\",\"/knowledge-medium/src/data/blockLiveness.js\":\"1988198b319bf602\",\"/knowledge-medium/src/data/blockMerge.js\":\"801bda857b7463ee\",\"/knowledge-medium/src/data/blockSchema.js\":\"67dd364aa2e4b4ce\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"8c1d84f47e9b9409\",\"/knowledge-medium/src/data/blockTypes.js\":\"9dd426094d7f9c15\",\"/knowledge-medium/src/data/childrenView.js\":\"cac698770bf77412\",\"/knowledge-medium/src/data/clientContext.js\":\"a37e04b7653512fe\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"021b628862f620a5\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"0fbe32d6c59d6b43\",\"/knowledge-medium/src/data/derivedIds.js\":\"ed23aa9767e21564\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"86735235b2162cd9\",\"/knowledge-medium/src/data/facetBridge.js\":\"9db9eb29d74e97a0\",\"/knowledge-medium/src/data/facets.js\":\"0c99c10e603e6352\",\"/knowledge-medium/src/data/globalState.js\":\"7f67220c70eb710f\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"b972b67b12b30a78\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"284214ae62ee6a3b\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"ec38ef4b436be484\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"d35c5791767fd8b1\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"aa160b9da8597968\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"0443fa94d983418a\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"fbd19da223c461f8\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"2d4f84198aeb3d17\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"b694a3fc71da4294\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"f5f5cc9ee8b75e1c\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"7d9e48e664314e0a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"ca4f69bbe40642d6\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"16c3572d9efa5a02\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"2ede4136d336b6b7\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"6bf3a3cdd7de33c6\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"0d0327b93ecbf07a\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"386ba6e205789a73\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"23e1b513313efc50\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"9fb856a7f884c22f\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"c035bceba7d33e80\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"ab9a80e6d1ffceb0\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"9e184020f61917f6\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"99fe01db8e987a14\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"0d0d7a0f7d68e85f\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"72637df630712aa7\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"40e89a8a1b17433a\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"a6691c5d3993fe44\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"7f876781d38c3208\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"55ea7db19caa612e\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"12f861ff75b19752\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"f796fff2154f96a9\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"02a77ffa92f3c255\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"e7d88545ee7f7608\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"cc2fb86a64a9acab\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"7dfaf5d9c411ce8e\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"81ecbe1eb6361f8f\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"51eb216c1a25c25f\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"46ce999ede8dfa80\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"cb6b5740b5618496\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"fab2471d847b82fd\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e91b20800df41a54\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"90b15cc79eb057a9\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"cb07d1fe75d5de1b\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"3a3144bd4eeb6c3d\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"0e11de83a649a5e8\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"736c27a6dde72010\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"4665db8ede2206f9\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"20d2ce4750540757\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"9681d2b81389dc22\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"f3d1666b57bafb37\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"54e25525dd1d0351\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"cdda2f1766fa0e68\",\"/knowledge-medium/src/data/invalidation.js\":\"e6a7fab33918b965\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"b3a0037fd3d7a87c\",\"/knowledge-medium/src/data/kernelPage.js\":\"311df25158236bc1\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"927969722e5ca3ab\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"d6556cb1df8354c0\",\"/knowledge-medium/src/data/localDbStorage.js\":\"fa5d71873c9c349e\",\"/knowledge-medium/src/data/localDbVfs.js\":\"9c58961244636177\",\"/knowledge-medium/src/data/localSchema.js\":\"513bb20cff9d635c\",\"/knowledge-medium/src/data/maintenance.js\":\"1ac91cb4afe38731\",\"/knowledge-medium/src/data/mergeProperties.js\":\"24d36a0e038bffd1\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"eedf6efb4dff8140\",\"/knowledge-medium/src/data/migrationsPage.js\":\"1aa2a1174a0bc824\",\"/knowledge-medium/src/data/mutators.js\":\"1f692496393c2b69\",\"/knowledge-medium/src/data/openEditorState.js\":\"25035006b3dc1f2b\",\"/knowledge-medium/src/data/orderKey.js\":\"12c0baa33ca5e7c1\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"cef919f2ff6811ea\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d07dcca5b6997e4a\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"b0ab1d07c9075bae\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"cac0bf38f2a85ac0\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"77e57fb92916de26\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"aa7254c48c16fec4\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"ca187c70742897fb\",\"/knowledge-medium/src/data/properties.js\":\"e4baeb24ab3b2249\",\"/knowledge-medium/src/data/propertiesPage.js\":\"3a957f2f369fd44e\",\"/knowledge-medium/src/data/propertyChildren.js\":\"71a5936a4b7ec5bf\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"f0f569ea9bbcb533\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"c2e1beb6df60f03a\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"aca68613e83f2bdf\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"f23254de1a326c68\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"9d0f7065d91ca570\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"cc81dfd28bce3cd8\",\"/knowledge-medium/src/data/propertySeeds.js\":\"03a4074e26c2628d\",\"/knowledge-medium/src/data/recentsPage.js\":\"0a4cecbb5995328c\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"39c33bd27103d83c\",\"/knowledge-medium/src/data/referenceBlock.js\":\"938690c6f654b928\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"09d1f1222147bab1\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"233461b243d19424\",\"/knowledge-medium/src/data/repo.js\":\"9c5519ca591dc156\",\"/knowledge-medium/src/data/repoProvider.js\":\"c946b374fae84126\",\"/knowledge-medium/src/data/rowProperty.js\":\"4888e0fa48d62bb9\",\"/knowledge-medium/src/data/searchFilter.js\":\"6bb09a4957ac3ca9\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"14d2d1faeac779d5\",\"/knowledge-medium/src/data/stateBlocks.js\":\"5916e45162cc1a09\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"ed449af7073504b1\",\"/knowledge-medium/src/data/structuralInsert.js\":\"c684a34c2f0deebc\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"13cbfd63122ec1ae\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"bf00ebf36a8fcb66\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"73ce5bd97f3e9059\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"88be591ba3849950\",\"/knowledge-medium/src/data/targets.js\":\"751dc4943531a3a5\",\"/knowledge-medium/src/data/typeColors.js\":\"bcf39acee6f9002f\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"cacb223f007b974d\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"81164d54cbebc901\",\"/knowledge-medium/src/data/typeExtraction.js\":\"cbbbce028efd84b3\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"df67dc872a09e89c\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"2a30ad07353711cb\",\"/knowledge-medium/src/data/typeSeeds.js\":\"7cbcf334ea48858e\",\"/knowledge-medium/src/data/typeTagger.js\":\"9c67153169bb1758\",\"/knowledge-medium/src/data/typedRecords.js\":\"657eb1f78f9df485\",\"/knowledge-medium/src/data/typesPage.js\":\"867862595fa80a79\",\"/knowledge-medium/src/data/userPrefs.js\":\"07d0baa6ceaed7e9\",\"/knowledge-medium/src/data/userSchemasService.js\":\"0c45c90bcec5cddd\",\"/knowledge-medium/src/data/userTypesService.js\":\"9199a0de4e14e6e6\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"26ddf69808acbcc0\",\"/knowledge-medium/src/data/visibleChildren.js\":\"476cdb310c5928e0\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"5f0f512514c075b2\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"00496ba225ced653\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"43f2952211e22991\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"f3aff799245e95f8\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"8f72f0bb8e495e88\",\"/knowledge-medium/src/data/workspaces.js\":\"e7bea0b9adea1b70\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"03bd8a2f7bd98215\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"a6ef3827940f0d43\",\"/knowledge-medium/src/editor/atTrigger.js\":\"a596704d0a987efd\",\"/knowledge-medium/src/editor/autocomplete.js\":\"34c6c9b6399d7daf\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"798b6bf257946e60\",\"/knowledge-medium/src/editor/contentFlush.js\":\"3e099088fdd6e515\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"d549b12f42467655\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"3b89ef1caa860c6b\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"1b3ac0e48f2b7bc6\",\"/knowledge-medium/src/editor/insertImage.js\":\"c2abd6cabb13164d\",\"/knowledge-medium/src/editor/openReference.js\":\"08c5c6748a9b607d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"2817891709cc3a75\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"d094124db2d30ab7\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"bb93c8e9ba54fc5c\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"4fc98c6f86be2693\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"0a3cc410e32e1c7d\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"add50e7483b02578\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"4b9c0032fa09c055\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"3d5239c42efc3c71\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"b3c95bf25d6a8c18\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"71b64e34af4254e5\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"3c37b1976d5a0e2d\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"b0d0eb8c3a57c66d\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"630eeb2402c9a097\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"36855ed33e304ff1\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"76e6e2310e02b61a\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"917a12a91a3a77a4\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"6b7f8f0805e10bac\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"b91ae16518bc2637\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"972425106c5eeb00\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"7e04163318a5e8b9\",\"/knowledge-medium/src/extensions/core.js\":\"c54166d5235c23b4\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"44046080ebb0c323\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"6135bb7a40b4fb39\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"ad75398bd9aaca74\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"6ba15d2fff6eb657\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"4012b8843fbd3173\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"645cf7ba11cdd130\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"66f41db2515cd6d8\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"af25facf08d530db\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"dd852e3657270537\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"ece352e57b775a0a\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"2a206ea0da028d27\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"c22bd97f9f87b7b4\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"4727c967d60cbc03\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"1dbe8520be97fcba\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"49a4a9e9c3f4a895\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"4d456c62d42482da\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"d4f53139661fa55a\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"c2aad45671096e70\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"4c7510fbf4455ffd\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"09a397dd86b70563\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"c26c996183a2de3e\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"d9e41e6a05103de4\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"0b9de5f74d976546\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"2b7351d870ca1daa\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"f2e0b03d18695d56\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"e90b4b0d3f1cda19\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"6885263dd95c6a3d\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"82ee78e5d536d4ce\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"d026f30ec6d89ef1\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"b01cfd8596d003a1\",\"/knowledge-medium/src/facets/facet.js\":\"e0a469cc0157ac75\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"0616a8771c9d330c\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"33b802598b456b21\",\"/knowledge-medium/src/facets/togglable.js\":\"5e4046c1af493f88\",\"/knowledge-medium/src/facets/variantFacet.js\":\"5000be32b617aaaf\",\"/knowledge-medium/src/facets/verbFacet.js\":\"37aa71301a71e8da\",\"/knowledge-medium/src/hooks/block.js\":\"22d150d851ce7699\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"01e859d55f22a8b4\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"2db9c20ccb3f906e\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"89e2aa4b89e4fb58\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"15098915717d146f\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"40961bd1ab7993a0\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"4f5939379fbae5ec\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"b4b0992189c96e14\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"f8185f4577866a3f\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"6b79e41c43b39893\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"42908a5df9c15c83\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"f97f99e795c9a3d5\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"a9ee563dfb60da83\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"a902646df538f1b0\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"046338911849170f\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"6579893c192687e2\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"2521bd1f9612c379\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"f07f6449e1751d6f\",\"/knowledge-medium/src/lib/utils.js\":\"30d9e712ed50cc50\",\"/knowledge-medium/src/main.js\":\"8bdc709a3c4e49f3\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"f7934abfe1f5af61\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"1335dc872d5cc9c1\",\"/knowledge-medium/src/markdown/context.js\":\"8c99dcb7ef765838\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"6eeb1563731737d1\",\"/knowledge-medium/src/markdown/extensions.js\":\"4ee5e668fec9d455\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"6f3c01dabee8a725\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"f271d3d6cd0d5b69\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"920940f130ad3928\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"4acc0ba8cb4abab5\",\"/knowledge-medium/src/minimal-editor.js\":\"08873f69797a80b6\",\"/knowledge-medium/src/paste/armedCut.js\":\"a2f14d1ac79c97a1\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"efbdfc4812f2f39c\",\"/knowledge-medium/src/paste/clipboard.js\":\"ed283247a18f8427\",\"/knowledge-medium/src/paste/decision.js\":\"de48a904bed769ea\",\"/knowledge-medium/src/paste/operations.js\":\"f0856b4afbe65b94\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"11e4cb2cc701c5c4\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"47d057cd46045cd0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"24176ce4adb3d966\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"fbbb715e5ab87967\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"62a55034abdcb811\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"2e519755c19de06a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"a36adcd833cdd09d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"fe5c0f705be9d30a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"2c760f82c1fd4134\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"3f9dc3473a5e7447\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b5726d5d6b60e6c3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"24e0835587e46a69\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"dfb9049b39c81c9c\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"76c8d7df29daeeb9\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"2a250894a33a467a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"72834f3caeb5285e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"511722538f52894e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"1849ce6e048b958f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"b1ee5045c1cef924\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"1302bf63cbdd7b5d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"4055e4c5bf77f579\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"2f65fd352d73dfa4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"9e6e690c4d87b6fb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"a8f817b98097a13d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"a1fc6576917076d9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"5253219226c154a2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"12e7afc8a6dcaba8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"7f39b2f5544b87d4\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"d882c3481433b7f5\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"9c6c58f3fc9d0812\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"d8f0705b9b4657f2\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"e08919a064ca868d\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"f845f268237c62a0\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"6ecfcbd468aec3e1\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"7353ec1c5887e027\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"15ebcaa0f3fc4154\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"188292005447fe85\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"a41d5a5689d5b441\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"cb5ab79e37b088e5\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"714e00556695dd3a\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"9989bc82919d5b22\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"5f01e350370ce2f7\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"539b830c1debc633\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"b8a21b296c85a6c7\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"cb7ae0769ac9bede\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"3e104d26f3579c82\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"3a0c4b8e470122ba\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"01ede9a6503d7cc5\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"9b83ae7d31ea3c56\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"4d4cffd49ee50152\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"3f5b965d9f3254ea\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"ffbae2fcc2db8584\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"8b4d73f12f342dd8\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"4c04bf8de627d96f\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"0685e893b8f0456e\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"3984263b78fca115\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"bfebdeeb24c450e3\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"f98f9920da298cb6\",\"/knowledge-medium/src/plugins/alias/index.js\":\"65c53b978a974e8c\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"719a8188247b0ae8\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"28123e96bf373720\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"13fd06d5a6a6c421\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"86e99a9dc30a6693\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"2dffeaccb746fb86\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"eca1ae615544e7f4\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"8dd95b2789967549\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"2f4550948f99d232\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"c678bc20a80ffa71\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"bbd62035202392af\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"617c90fd6416ecb9\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"090f5e97f288f3fa\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"a7d0c52a4f9e34f2\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"6f70adfd6326209e\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"0ac884df9bb67cbb\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"503c63183480d345\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"5155edd437a19b4c\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"27ed6aae0f83a77b\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"6339e168edede208\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"ed415c424b8fcf5f\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"6fbfa485c1bfaf5d\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"217d8960def3444e\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"3e2ea664780d06e9\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"93413410b866264b\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"37401ef17ad1ec52\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"37809e85d50a3771\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"de46a280b763c19c\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"4d0f98ec7c5bdd43\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"c1884a1f37cd8b9c\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"96a99ebb1b696075\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"8f5b74855b921287\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"cc89917d187f1d0b\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"0d87a6da6364a252\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"e2f7032dbf3a49a5\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"154de06d870b9891\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"1fd37bc2c582360d\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"49f8f63ee90ee5f4\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"edaf68c13a75046c\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"9d57e23f1d104ad0\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"89c0935c7f31d95f\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"4dc8ebc8ede6de31\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"ba7ff090a7a5d914\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"fc2c5654e1f163ad\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"8d128a3a96935c7c\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"a41bccbf5dac86b2\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"7520f45fc11c99b7\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"3bce6b659c7368b6\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"9587c53bf54e8ead\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"3cf255fc2c6413c7\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"0e60effb704a6bca\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"911ddd6b94a18ae5\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"f48ddcc5c09ba715\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"c4cf935067d9e007\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c255dae3061de14f\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"91751944ebd632e9\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"ad37d73a81857bfb\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"e470d069395afc5c\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"a76e0a696217460a\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"d7e5c4e49a478475\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"e7a92884b01a784b\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"95d52c4f55850a45\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"08766c6b59bc53e9\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"8be6ddee893353e8\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"dccde56494ae026e\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"f3b723b76625881a\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"7a9080127d08c75e\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"f44cc04bad0097ca\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"264237b53a1b65d5\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"192d3add5b47e0c5\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"0e456e64d1aa8209\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"bc0dd495f0338607\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"4f7a2eae578952d0\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"d8df6be7cfd6381e\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0d07b2627b24b40e\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"13176eaf7ac0f542\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"57feef3c0005b0b2\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"9e30c36fce485518\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"27230db7d155114f\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"919c7800d399846f\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"78a25bf7cf8860c7\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"c75b6d5d9e2450eb\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"da701f3178996cff\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"e6b91ebd9569eeb5\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"0eea6a6d77990405\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"f520370d3b28bb4d\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"210aa0a10a5b1b88\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7327da916374deda\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"c23e81aad2600f94\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"4cadc8fbbe290288\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"4110705cfdc36c62\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"724d412d88676040\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"de805f67b2654cc4\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"255bc830c7c5dddd\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"c9d3640752dbd9cc\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"9c93eefaf5ec31fc\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"e1e553e716709f97\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"c719ebbc4752a81c\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"51c5a73bb8cbf0a8\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"fbb0813feda999d3\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"573dc62464ffe534\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"cd7c7e93923d16ea\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"9885d6602e884fc6\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"ba7637ab45bb3457\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"1fbe6f360c96c714\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"1bacb8f9fb18bc5d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"2c79b4e17ae990b5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"11cbd223f87b7350\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"7b2e09d0b63266fb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7d27fab2cf99a493\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"ec9b1ec6fdd5eea0\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"12b3e330840815e1\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"c6dc619e6cc1bfe9\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"5ea9bffb9acacad3\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"87decd77b6a48647\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"d6741a37c720acb1\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"2125d5f13d5ce601\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"8f76979d730f769a\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"8e68bf0bd1ef5bc7\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"b7c0400257d2212f\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"fde67bce93f90d32\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"8328374a4da53d0c\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"079817d10593193e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"bf2d3f3509c0c494\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"983ae05a52372c99\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"020dbdfa5fa066ac\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"2141e810ac3a196e\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"0f6a339ea19b7bd9\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"8e5c9d303f474743\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"470fab9d028a7fa8\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"fbe2b1e88045e2a6\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"a3bc3c6cc353db36\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"0529c22bda6de1d8\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"81dc76abfbc768c7\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"86695e38109ffdaf\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"1a2c02339cfb5832\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"91ac0e3ea904d10e\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"eeba76b0fbc07f02\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"e2c7e9b77753b782\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"c6a9473ea5ae5947\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"55ab4f57bff5bc14\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"111b3b5ae4ab9391\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"2a8d59e3081a842d\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"d8dfadc89e0edfc8\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5838cdcd893dbeba\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"0689a5169df96d0d\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"5de891ebb9bb28db\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"7de00562d6366f46\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c2565deddde2b0dc\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"e98b9a378b9f6ad6\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"a73bae642bcaa212\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"01be393b9087d4ac\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"e191df1f59417cc2\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"741760be487cf173\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"2e2db4bb5cf26c3a\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"e7460988d8a6b855\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"63a38cc834b123b5\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"73ba50e6f2e8d62f\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"c952eadc19576c8e\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"7533ec5536e3614f\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"6573121a153e2e5c\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"8c9bd0e5ae494267\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"309b2690746505e9\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"8792127ff264af6c\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"5f081a2ce46504f7\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"4c89a231e8e7b844\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"5fbcf237ee83555f\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"bb0ad77dbb88c120\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"e743284b86cf5470\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"6708b91e24b84f4a\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"8936e261c2b74fe4\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"c0407979d3374828\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"8913b4f3fd2e155a\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"11aabcdb125f718f\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"6811ad5f41aa7940\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"93fc13a2225a4c99\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"55347dc67300cef6\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"04f688d398ddf67f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"6fb914d30643c74a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"77bde8c2f0b03e12\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"7a77cfeb23a4a938\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"213cd1ec2a886520\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"5f9f10c92cfe0705\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"70683cf418e9a293\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"6a7739c53bee38ec\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"e12b9573aa65c8b7\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"dda089a4570f4945\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"a8c0078806e6e3f6\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"c68daf1a610f48e2\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"62eb0f67349e02b7\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"e7295e10b7893857\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"9ad9bbae8b583e0d\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"e08da40149dad224\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"5d22b8a9379efb86\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"9465e4b5adfb001b\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"ca3becc86f31076a\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"aac3430dcb3cf112\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"c95181f02cda8521\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"aa6168d70c7d010f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"c53ea082ffe07118\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0a2e128454d1728c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"5d1155ec7dc6ce92\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"4f322bf9842c053f\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"13588009021c5151\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"7bce126132597b7d\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"e3800d24e3d62eba\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"3d386582462894e4\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"35f8e00845fa6efe\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"f7f13c3820e9335d\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"2d7126a3085800c6\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"434187e8c4269ef4\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"1bc59b9cbce96cdd\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"0353ed21ac0dae18\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"30ebcf7c6d4841f9\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"4e92d4c120f28c2a\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"30dc7535c0d1c148\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"0813a8d3ae46afc0\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"f818cbb4acdb6863\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"0b33381295b89fb3\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"cabe279121e88853\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"03e6ffdec50f6caa\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"c5ef254b49feaba8\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"92d8e01cfb1bef0d\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"5a107fa6a19c6529\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"7038b54065eb6c68\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"5ec03783318cde73\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"fe67e8117f8bd23d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"67858896b5e0cb4b\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"25ac9d5f35ff8a49\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"5887919a83cbeae4\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"81f1cc7525034991\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"5c6a28fe5e83e975\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"763fa8a564cb895d\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"bc31cfa48ec50690\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"238ff6cc9a53df01\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"4016a737f4d6394a\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"db841896ed98eddf\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"159d807cf1285a37\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"c19d1e2de68fd998\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"f8b79810af96dd0d\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"73ee746586a52684\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"0480f560aa4b11f6\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"00a62e89f29b8344\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"3ab178d412297566\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"2a8a9bd7a35c24a9\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"2eea69f211e98190\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"c7f5a04512b8f897\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"1b9973b6e2a8cdbb\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"ff11ed241df46b50\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"b2aabeeafb6f65c2\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"afe5d16c515902fd\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"87e815edbdb57df4\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"37c1e9afb1477934\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"5457a7be7c04edb9\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"828ebc6205c30925\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"0ff7ef7bb2620dae\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"818ad266d0f80674\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"cfd0c1925d665d7e\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"868af358b3867152\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"0d40af742fea9445\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"bcdb3923a5cf82ee\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"940b064a1eb02788\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"00a2f51285204957\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"75bab3def48e9f04\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"643271faf3503595\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"0d9c24b5299cb8cc\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"5cbfe7d9f06270ee\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"7ad0539a173dd60e\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"6dffe84730a0fea6\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"3416de136eaf1ea8\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"ad63726bcc3ff162\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"73556fd046e7889e\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"1d044c0e48dc265c\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"a6ba3366e4e7eb42\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"ac8ee90d29547b2d\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"30be7dc35f85ad4b\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"de4a07cdb5df5542\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"d22c5044a7584319\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"41abeb7d14b80d61\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"2a8f6b7c9995b424\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"c75cbc423920e9cc\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"72734fa938969a90\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"62e667866c89ca67\",\"/knowledge-medium/src/plugins/geo/index.js\":\"c543c329d077a1f3\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"9c0c0501471232d5\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"6d18e964704cccf3\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"3bf3eb97a8edde0e\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"a79f9ab745d4f679\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"5af3e59324cf6165\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"894ff69af8ee1a08\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"b784327a28ba8502\",\"/knowledge-medium/src/plugins/geo/query.js\":\"a575bbb71608663b\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"ec46e7e5fb43f4d4\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"0f179f6351fb189b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"f40b868d70468bb1\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ea1691293874e2dd\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"817cf6a7ee6be105\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"a8772c0691fe80d2\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"8b514424dce1e6e3\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"90699eb4fb283438\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"356da70ef2643ca5\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"4f2da3f21414a156\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"f778e092c9acf55a\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"075d366cc9dc2f86\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"a4356e06f7d055e0\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"090dc36395525f5d\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"a9961a8a12c2656c\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d705d362ef6d3f9b\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"f7e8e4915abc24ed\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"4c0a078521c4f709\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"a09a583d5e025743\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"344100a18bf7fca6\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"ea006b6c9fa33031\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"e9d7180fd01edaef\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"b6bb524050c61d13\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"eee45d4cc2176635\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"5487b865484bb213\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"d36e9f9efba96d56\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"67514bd7f68cd40d\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"6295f156aee5a442\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"456d9623394400ee\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"19834db7db6b0f29\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"7f6b3ee01e881316\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"596b0f80d9da228d\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"8586891388f209eb\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"37f1e80d8b309642\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"2166cadb420a713b\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"0058add85b7a2190\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e2cdc526d2c222dc\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"dbd778a4b42beefb\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"426fb6cb695ac153\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"35272dccef02b5a8\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"6bfedf470a46ee08\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"4e348b7b1bf009cc\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"f33d1307dbdee201\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"7709758e27ee5b6d\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"90d6cad6aa06ee49\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"fd46315348d6e152\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"3617f367abea6751\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"d402dd4ab243aa89\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"e4c0d1742699d98b\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"974b941d40bcb752\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"1345f5a49d1b1488\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"53873573d5eb900d\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"594daf78ebe85add\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"07ab63cf48d12f8a\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"5c183921662dbee4\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"4a196b917baf0207\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"4981a62d6e9c5753\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"7fb06cf33a60562d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"79edba72e9b1d54b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"fae346ca80b59bba\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"55503230b6e81089\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"a4febfa5fc1ce48d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"a6fb31c580bb0ead\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"361436c578b543e1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"892d61dbf9871a0f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"3c7221ea83f660c1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"3669741148b45fa5\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d87b0b65daadb597\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"e1398ebdcaa58870\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"f8dc7c75e844905d\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"589f0cc2d862fce8\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"bd84b97b372005df\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"0bab6671e74df866\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"a86c0744cd3ea669\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"99c0985b23c834a9\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"d2f6af1810e85dac\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"630b0ddd05d0fd60\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"3e5f4fc5854309fd\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"0d71a9dc936212ba\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"9a360c7666641388\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"2f502d12bae85438\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"6447732172b9ecc6\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"208de96e9b574fa3\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"dacf378e40e9a423\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"39dddb38682df0da\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"ac4f8c62c5f19fee\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"bf53dcf25cd0d218\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"1d314f55b13efcf5\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"7d1319234964242c\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"fa1528a6f75b9f5f\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"dd18e6438a17f964\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"efc9667550abe61a\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"9fcb7e0b89c5adeb\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"e77abf20b94ff297\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"0783afd665e38a22\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"f5428bf38689186c\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"e71c7da6857b3164\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"1120ae5453037853\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"cf6b52f9c9314a25\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"13feb2b1e1213f32\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"3ee28f0f805214f3\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"86d0af89539b2ecd\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"6a34577d52f29eb6\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"ba0ad157b915e59d\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"681e53c646a4a518\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"59518acd421fb100\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"c2fb8ad67a84bc43\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"ee791607b32c594a\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"594294ae90ccc9b8\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"f13b7c23bdc4092f\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"8456162a755f48d2\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"b7ff05467fb86d0d\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"c6f09ea5bcd41a1f\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"350ee2a9be417405\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"b8f344f6ec6856bb\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f8be602c6ba4eb61\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"91a13dd7b34dd6fd\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"5561b0355a6f4e1e\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"aea8e5dbd3cd518d\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"fbdd4a4395528d22\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"3e882c10e58463d1\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"c95529bfe807630c\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"bb924c6eace0dbcc\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"bfc2c6fa36488555\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"af2182e082e623ca\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"77f13acf42e3fef5\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"781e2e3957aa5724\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"789342293e4a1a14\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"abcf899b47008c10\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"02c1e65a7df61ef9\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"618afd4dba4882fe\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"96b9762cb4b09254\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"6894b9ed17faef71\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"1b6478949103c113\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"f42295dd40f06d3d\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"a00b80d79c26de03\",\"/knowledge-medium/src/plugins/recents/index.js\":\"78adb2313dd1430e\",\"/knowledge-medium/src/plugins/recents/target.js\":\"60d2c01709134108\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"42a35833c132a0d1\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"eb617978cad7613a\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"5d0b9c16308992db\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"51c5f1f611a59175\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"f5ae5d18c4be5e4d\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"f9741e53a3002727\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"1ba6d862015a4269\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"ff39b8a8eaeb2987\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"198e03b40ebfcbab\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"3c03d7b0209b0798\",\"/knowledge-medium/src/plugins/references/index.js\":\"13e9bbbb9d573530\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c10cafb50fb5fac2\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"d876804e90109217\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"24b5d10b3d3a8ee8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"a0272ea8aad3a8be\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"8cd8c8041647f7a6\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"9f8329a772b57b00\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"b54d1758db0a6330\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"2a21eaea1b4e047d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"1b2a385acb0538f2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"5f015deae2ce1361\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"55c6f1141bae97e9\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"a0807706c80eda93\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"8ae8e20b2fda1f75\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"a35fec0ef87b4fed\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"632ba3b2c2f8acac\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"c0e542be9936fcf5\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"d5fb0cf3bfc237d5\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"7613116904de9fa4\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"be8f01e47dd33b69\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"f56405a1ed5f933b\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"78e2f021227883eb\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"5f97afe28f8c3406\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"034bf3066ffdd1de\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"bdce92e310dfd122\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"e742ceb36a9177e9\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"db2494fb2fc00abf\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"789fb31debfa3fda\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"5fe29e179670f0d0\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"0ef5d269982beb0a\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"a51845bd4a79832e\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"b7cb19445125a8e6\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"6f05d179500444d3\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"11616ca7c75613b9\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"47728b85b619f90e\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"31d9a78330eb2c98\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"73e03c67ee195d46\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"885f679ea5c703fe\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"0575b82cc3127c65\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"d11730560d798c20\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"871d88bc17c7b980\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"2fa0d7aa7e708897\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"7a814e9cf04a11b0\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"831f3386058626c5\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"1f36fa6ca020f0d8\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"5dd79561890c6574\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"37a1442857b94a96\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"6b8ecba44e702479\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"6225be49826e3190\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"494b2731d1bf7a2e\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"e5628fd3bc2444ce\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"a8682f3e98cd4f93\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"a2b17301638baf00\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"62e111c744110546\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"2766a8f24737a228\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"9b632724e0ac2fdd\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"9263f4b21e0d03f6\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"d7215ad78cda3301\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"e9cf73b7ca9506bc\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"3d86ef9a03fe594d\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"25fa30d86af30df6\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"6b244715ba2129a6\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"564ac4f8f31fcc4b\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"6eadb74a065a2d96\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"7202dc045de1030c\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2b7944187c4c809a\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"ac90574d09a26bad\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"19296561bf3a6eeb\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"9e88adbaefd9e24f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"21cf4afdfe33a4f9\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"d78e672e63d7dd53\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"1c478d047a3549d9\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"8ebb499b51470f6e\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"2bfbca9f1d755c75\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9255c8d3bc638f39\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"e4a2012ee7dacf84\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"670aada1f2aa1c8a\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"fc28b90cd5323d8f\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"a08c9bdaaa3179bf\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"d7b5f3c34d6572a9\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"da06840f36163cad\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"54babeaf23c4b5b9\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"056b5f526f20938b\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"0beebbbde681e90e\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"19b9392e4d898338\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"48cf15f31c611f27\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"c2d6999c2c62c842\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"28fd04e4306be7d4\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"e5b7021f21533183\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"296ee2cde8cc460a\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"1a68ab57d550c0af\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"df516fca5b035172\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"9fc38c753b870520\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"3943d6f901ff2ba6\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"443ec91a39889214\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"af883c394b8ac870\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"89106d7f6d6b64f0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"5d5ae99b6e5130a1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"f884298b1d09c106\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"1a9d8a1456c91206\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"139eff6171658c65\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"f083048c163afefb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"ff791e9eb27d6ac4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"7b367b9dcb3419b4\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"c37e04b1399c51d8\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"da15364498c7bdad\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"73bac082370d3f9f\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"df25a1917febb61d\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"45069b1c6715ff00\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"0975c66c62b980b0\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a71ffb3826e9fa79\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"343186a86fafb69f\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"8f5409fadbb88235\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"d93967126bcaf2a2\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"f4fd66920d6c8ee7\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"95fd3644df58969b\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"67ca27bc661946a8\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"6708569a719f31b2\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"ef1153033768c781\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"f4a6e21af5c6d113\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"906bf6ea6e9352e5\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"ad45a04d93160d43\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"c9e4936d6d253772\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"975a7f5ec664d35f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"4e110dc9d881c4dc\",\"/knowledge-medium/src/plugins/tables/index.js\":\"06b5914edd9cd612\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"a457c88ee7289be5\",\"/knowledge-medium/src/plugins/tables/model.js\":\"0b96ef3bcd6525f5\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"b0be3a99c0a260a8\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"490e7e01cfec4dee\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"eee4ce0645461c4e\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"1b1e80b1913b9dca\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"cac3171706545bd7\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"6334942426047f66\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"6b034308114fa010\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"4b623bed7faa9544\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"0f2937cda7195a7b\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"6789bcefe50d195d\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"0e940272c567534a\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"e2035fff76605ae0\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"88be2f16e9cb31d0\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"a5f02553d106e4c7\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"e13b5eda38a9c15e\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"0e1d6dd56a1854eb\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"f7c78ec89c668a68\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"4e499fed0a669d49\",\"/knowledge-medium/src/plugins/todo/index.js\":\"8151d4d6c9e804aa\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"7924619985047bcb\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"d6269bca2d4b3a36\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"f891a01804cc1c53\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"1ab829f5889ab5d2\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"587c5b49e0476bd9\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"04b1fb029de482c5\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"2fc253a3f4a980d0\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"c2b5300363effb17\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"c63b54816d21e074\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"5ac02cec74636b9f\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"592a3b8843483d73\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"c40d67dc50899218\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"85ac0a678e1c43f7\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"3677b9cd8fbd8647\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"874099b56c2175b7\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"b7cdfdd47503687f\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"0ad064ab4bbdb2f5\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"6e62c9660a46e8b0\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"80abf8241bd29b45\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"85c6bb91fdd56f1c\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"a70d2d6defeea042\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"ab0f4dc89c2ca48d\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"902ff83b50c47d99\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"1b1da080dad079b6\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"330c2122a1bacaa6\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"37180b03f1bff027\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"9aff22e35b72ca44\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"9db2760ba2f8d13c\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"e57c99cda16fc65e\",\"/knowledge-medium/src/registerServiceWorker.js\":\"41c6fd162733c2e3\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"d55707023c976c8c\",\"/knowledge-medium/src/services/accountSession.js\":\"64097a4ff7faa070\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"e943074464bd3cc1\",\"/knowledge-medium/src/services/authStorage.js\":\"de5c4b78cbfad5fa\",\"/knowledge-medium/src/services/powersync.js\":\"79d4b7b39aa5934b\",\"/knowledge-medium/src/services/supabase.js\":\"9a39ccd211fa5345\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"628f324227557d0a\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"ca8779a4482d328c\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"d74980a06942f87d\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"c94053155ce4251e\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"0b27a04d9228d527\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"000eaa61a4b21e0f\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"eac54df47422375f\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"bf33855735bf867a\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"4d7a68d68186da78\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"8bc481752712fb59\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"8081e70d91aaf163\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"ceb4417559a5ce5f\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"ac0faa91fbbbd0c1\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"4be886da7c998d53\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"8ad60e80c7419085\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"817703b1abefca8b\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"e9a601f76ef1c48e\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"9b41a6656013add1\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"56603bad80c2aa9d\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"8d8bb9ec0f812dda\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"b3668ca49ebac834\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"d8b706d8a310d9e6\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"d2d23eb8c745f376\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"231eb3af3e6b1f7d\",\"/knowledge-medium/src/shortcuts/types.js\":\"5998a54dd8de5760\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"7ab1d71f2d0d7761\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"bcb53ea69ba58571\",\"/knowledge-medium/src/shortcuts/utils.js\":\"9ce7f68d39342516\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"b44f33e6669e2656\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"eb8907517788e972\",\"/knowledge-medium/src/sync/byteTransform.js\":\"7a461e95b1232ecf\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"7386485ea26764c4\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"f0b931cf0fdbc505\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"5f7668b86d324b09\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"da10a17f5f64fb7d\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"34c3a02c825f8781\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"017e0963db727330\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"30ab575697166292\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"c742e0832152ff33\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"2017ab1e837f7c0e\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"a96b5b2ca5d25a42\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"51ebcc9ce637e971\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"bddd9d21836c6196\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"16af0d64169654cf\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"83a4bebcbcd22172\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"540348a11975b98f\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"8bd540e0358f4da6\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"59834c3ad9226b83\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f843e936596502be\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"03767e14618dd235\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"a79c62382b3fa9d9\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"b6fb1597632297d7\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"dc8133400c1ae621\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"6b53603563240c50\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"aa03dbbdd9a30ae8\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"a40a8fa8327e3bf5\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"27bd046d1966df91\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"40e6dbfa474ec985\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"46672b899a0226be\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"8cf178c3db6b7b9b\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"a84f02931f0b1b06\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"7fac1f109e6ae194\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"90af0ed73e50b8b7\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"28afb69f53990d28\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"93fd5f0818aa735d\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"6180b8dac0ea096a\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"3d7c7d49fca7ace5\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"655acf6e4832d6aa\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"4b30f1d6b844be95\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"be3ae56bcdb24247\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"3574f98ab4f56fec\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"19fe5b1e894bfeca\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"68e5856646f0dac9\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"9f7006c8f72edcc0\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"b7012900d50b294c\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"13464caf025b2d6f\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"b1ae610fa3ef63c7\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"7285ba030a53f5f7\",\"/knowledge-medium/src/sync/transform.js\":\"f0b963f4e34c7d43\",\"/knowledge-medium/src/themeBootDefaults.js\":\"3c7d29ac0ba5df8a\",\"/knowledge-medium/src/types.js\":\"6f3aea73d8b40360\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"dbf1f88905e9276a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"314e7159f9cca3e6\",\"/knowledge-medium/src/utils/array.js\":\"d564e56a69c49804\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"98a5bf3ef7363375\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"407692505445de59\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"67f89a164cdf42fa\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"d36cecdb6a7b00f4\",\"/knowledge-medium/src/utils/callbackSet.js\":\"b0aec6a213b77260\",\"/knowledge-medium/src/utils/clientId.js\":\"0d83d4f16d02adde\",\"/knowledge-medium/src/utils/codemirror.js\":\"6575167ca4c46e69\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"cd45ac3aef6d6bca\",\"/knowledge-medium/src/utils/copy.js\":\"830f710a4df208ec\",\"/knowledge-medium/src/utils/crc32.js\":\"a8b4b1dc9a3558b9\",\"/knowledge-medium/src/utils/dailyPage.js\":\"4a746fee5b62d5a4\",\"/knowledge-medium/src/utils/dbForensics.js\":\"351dc740f13fff59\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"1c9a0ef6885ae52f\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"316ae88b0b602ce3\",\"/knowledge-medium/src/utils/dialogs.js\":\"218fef81edc89d30\",\"/knowledge-medium/src/utils/dom.js\":\"18764a83a23849a7\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"507f6c10d4b80ec8\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"3c0c2adfed0dbcc5\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"383f611c3ba7aa66\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"e653100b6dcbcf2a\",\"/knowledge-medium/src/utils/flipSlide.js\":\"894cd7e877a2a90e\",\"/knowledge-medium/src/utils/fnv1a.js\":\"8246a77ccc2f6316\",\"/knowledge-medium/src/utils/formatBytes.js\":\"861ed17d85c9ca25\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"143c0021f0e5e0a2\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"242f29acdb4077dd\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"5fd9c333d528ff96\",\"/knowledge-medium/src/utils/importFile.js\":\"4d7f41b5aa3fb107\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"ec6bee935d825278\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"6db74878709b42a5\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"94aeeccde07228f4\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"25d7f87af7ac4643\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"43fa9985c554572d\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"a60de7a2c76c50e4\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"3932048670a52b02\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"e2872987821b055c\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"a266bd3b2ab8d46c\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"5ff22009e4dff6d9\",\"/knowledge-medium/src/utils/markdownParser.js\":\"de21ce8f808fe767\",\"/knowledge-medium/src/utils/memoize.js\":\"c95bcc96ef0e952b\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"378845642e54db9f\",\"/knowledge-medium/src/utils/nameList.js\":\"c725ed40144b279c\",\"/knowledge-medium/src/utils/navigation.js\":\"6bb0f0074e1a977b\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"767eb8f66f0ed6e9\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"3b029589d70f46c1\",\"/knowledge-medium/src/utils/panelClearance.js\":\"8a0d56ea7475168a\",\"/knowledge-medium/src/utils/panelHistory.js\":\"6b2cd828a8ddebe3\",\"/knowledge-medium/src/utils/panelLanes.js\":\"3cc3331e232725d2\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"55c309166638f892\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"b453b0eb4a793de7\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"cb7c51bab061ef01\",\"/knowledge-medium/src/utils/platform.js\":\"dcded9bfa613b830\",\"/knowledge-medium/src/utils/pluralize.js\":\"22c28e02276c1d10\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"3356a38d74e4b8a4\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"535a22caeffc2377\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"c4722fdf5de8806b\",\"/knowledge-medium/src/utils/react.js\":\"749adfc8ecc4ac42\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"f17e638c04fa099e\",\"/knowledge-medium/src/utils/relativeDate.js\":\"cd227cae33d7c58c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"59bdff99f03ba232\",\"/knowledge-medium/src/utils/renderScope.js\":\"52136431057d3510\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"23914e66a3b8ce9d\",\"/knowledge-medium/src/utils/routing.js\":\"9eca0d329cc4dbe8\",\"/knowledge-medium/src/utils/safeMode.js\":\"bd11443f74e8bc68\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"7fdec35ec76957e5\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"955d0c60e9ce11be\",\"/knowledge-medium/src/utils/selection.js\":\"63b8c7ff515b22ea\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"9d85782ea0c973a6\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"74787e8a841cd706\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"150340d0ad2e2cd2\",\"/knowledge-medium/src/utils/state.js\":\"b1bd0796efd04302\",\"/knowledge-medium/src/utils/string.js\":\"43d0b6037dd52b61\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"53ae90f661541fe4\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"ee943c1dad9784e2\",\"/knowledge-medium/src/utils/toast.js\":\"5afaefb5cf4cf6d2\",\"/knowledge-medium/src/utils/toggleStore.js\":\"1070594b2ce324da\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"aa3bd0a574b5297b\",\"/knowledge-medium/src/utils/userActivity.js\":\"cc50d67e62039580\",\"/knowledge-medium/src/utils/viewTransition.js\":\"096245e896034c42\",\"/knowledge-medium/src/utils/viewport.js\":\"e6ee60caff14790d\",\"/knowledge-medium/src/utils/webLock.js\":\"f9ecc1a9c706aed8\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"0df69784b2db63a9\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"d801e08e65c59204\",\"/knowledge-medium/src/utils/zipArchive.js\":\"5eb26559168b4234\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"5942fefa7db277a7\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"1514b9c7ed1202da\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"67b6ee98ea150d32\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"64854812d267d6c9\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b444edd2250c9860\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"cb1e16939681628b\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"bce737103efc70cf\",\"/knowledge-medium/src/vendor/react-dom.js\":\"4ad3a37d0d86afa4\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"55cb6cf9becca03f\",\"/knowledge-medium/src/vendor/react.js\":\"a1b17fed56e1963f\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

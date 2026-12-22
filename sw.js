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
		buildId: "0256a8ee7d6c-2ab990c6",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"07fd6ce1358d2424\",\"/knowledge-medium/index.html\":\"07fd6ce1358d2424\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-D6TulRDs.js\":\"34d4bf66f2c20045\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"38e8c71fbb87abd5\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-1efaGUKU.js\":\"ccb5813d077dcd95\",\"/knowledge-medium/chunks/FacadeVFS-DVBgN1Zt.js\":\"a78d00cb00ddf7fa\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DhS6EMHb.js\":\"8d560a1c1803eecd\",\"/knowledge-medium/chunks/MemoryVFS-C7DLvEfb.js\":\"3636ccccbb1eaa09\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-B3p_9beu.js\":\"b471f217d1b1a641\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-8HiapiEF.js\":\"6f47f61be3630ec6\",\"/knowledge-medium/chunks/Preview-DvB1N0c-.js\":\"958e4fe89e2c18f8\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BJO3IbQR.js\":\"0b3ec13cf4801d2f\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-CnCYdDKJ.js\":\"8482e1b91b04104b\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-D4VVHU7s.js\":\"564594471a9bb72e\",\"/knowledge-medium/chunks/freezeExtensionImports-l7pSHYLR.js\":\"f55b3bd163831139\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BS8RGIej.js\":\"788348d64e60bbcf\",\"/knowledge-medium/chunks/react-BxtMp0SS.js\":\"9bfbeec039b2334c\",\"/knowledge-medium/chunks/react-C9DYCs4n.js\":\"09b413be5016b19f\",\"/knowledge-medium/chunks/react-CMxufpUI.js\":\"26f4a77769710e81\",\"/knowledge-medium/chunks/react-CXrrJ93G.js\":\"f3f33877d1bac1b4\",\"/knowledge-medium/chunks/react-Cta_o7nw.js\":\"52a4817a3c5377ae\",\"/knowledge-medium/chunks/react-D0j-E8wk.js\":\"5049bd2691f0cb44\",\"/knowledge-medium/chunks/react-DZ-uY97l.js\":\"8252e0371b7d0818\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CPL-rTne.js\":\"3566daaf0d0b47b8\",\"/knowledge-medium/chunks/react-dom-server.browser.production-pVVVd6SS.js\":\"d772b85e2bd9cb9c\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Cf1b3dgM.js\":\"97fe78ff210158eb\",\"/knowledge-medium/chunks/server.browser-BuY19Y-t.js\":\"368aba885eaa6e8b\",\"/knowledge-medium/chunks/textarea-B5TsxJ20.js\":\"03b9ba1213fbda50\",\"/knowledge-medium/chunks/ui-BRgjKBrR.js\":\"12a4664a23983a8a\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"54715559f8551481\",\"/knowledge-medium/src/appUpdate.js\":\"2c59c8398777cc54\",\"/knowledge-medium/src/appVersion.js\":\"2b8d08cfdf1dc126\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"0ace9ce4d4b5ece1\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"287c8e28b37b5aaa\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"d9df083944ff72f2\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"7ec11dab706a09ad\",\"/knowledge-medium/src/components/BlockComponent.js\":\"9e9ecd9175332973\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"8693c5c8c6084c39\",\"/knowledge-medium/src/components/BlockEditor.js\":\"40e4185d17c9d70c\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"902fb3decfa506b8\",\"/knowledge-medium/src/components/BlockProperties.js\":\"3d9067a7b3928b14\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"ca266f5bf67b83e6\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"f511cc25b56706fb\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"ee496fbc280c4f43\",\"/knowledge-medium/src/components/DividerHandle.js\":\"4ab04eb02335ec0d\",\"/knowledge-medium/src/components/DraftEditor.js\":\"dcc040d6138752e9\",\"/knowledge-medium/src/components/GutterPill.js\":\"b4aee914d0193048\",\"/knowledge-medium/src/components/Header.js\":\"ffb158f11215d5df\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"e1a9b8917d3e24f9\",\"/knowledge-medium/src/components/Login.js\":\"82fc9883b4dfe3d7\",\"/knowledge-medium/src/components/SourceReview.js\":\"8422299b25792444\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"b86cc8741e978458\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"f8127c51490f4fc3\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"90f508a442281f99\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9de7510536d0cb5c\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"eac6a1562b5f592f\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"e375ad6726e55c95\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"8b55d1028ba88a20\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"7e540e31df77add9\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"99ecc24a703e884f\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"a4b78d5a6e6bb8b6\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"48ab7110ece03887\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"5237c33b94ff1178\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"50efc68f17864e5a\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"013e94b0ce976a57\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"67b9fb50ce540384\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"62b03fe219e81193\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"5b61300756a29fc9\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"5842c1f21d4a4469\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"081a9a58f55d32fd\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"ba0a56c93a562236\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"3fafe97db0da28c8\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"db94a9b88a733e6e\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"6361ed017faa58a9\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"a9d5c11d864561a3\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"7c9bc5edc08e9b0c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"f9122fba13439e60\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"117fae675a70a2dd\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"121f61243b751be8\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"5d492a7d3bf4b504\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"61ce34f2cb8daa59\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"47b1b82cf3f3c583\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"33b12ac72702be5a\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"31a2ba25cc66b685\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"8b465b47de165234\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"f1e7b0d17e2c0852\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"bf1dbd040d20c285\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"f0ab727b71d430a6\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"77740cd015477672\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"3a77b1c911081c2b\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"7624ece40e2be8b4\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"17f843fb754a6a0f\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"b1e8715d9f00c19e\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"574c5599b3d91fa4\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"0a833e8bacdd0f00\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7896a12306707871\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"b50aac141e96f85e\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"619721667f4ac04b\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"ba028fdf2d471a23\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"0c0828adb9ad1e84\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"fa7390597c65ae3c\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ce357bd233dc4693\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"3b7f64c85785c856\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"0369378d67de7a19\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"aae5d286c593534f\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"5d5c06fee9a6e76c\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"f90592bd08d67dac\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"b3d621d9451ffb7d\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"cd46c304aa65638a\",\"/knowledge-medium/src/components/ui/button.js\":\"9b7fae0fb56f7390\",\"/knowledge-medium/src/components/ui/card.js\":\"a66e81aa108f5586\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"6ff7e689a22f3745\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"7211a61e742d0751\",\"/knowledge-medium/src/components/ui/command.js\":\"9db2a70e35ce6cd2\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"e6d3ba18614c85fb\",\"/knowledge-medium/src/components/ui/dialog.js\":\"b0b7443faeb72b4a\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"c63a8faf094be3c4\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"fb09dc3fbfe339fb\",\"/knowledge-medium/src/components/ui/index.js\":\"1a823e5e7279ecef\",\"/knowledge-medium/src/components/ui/input.js\":\"6b6a6455705c3102\",\"/knowledge-medium/src/components/ui/kbd.js\":\"2793b484f928418d\",\"/knowledge-medium/src/components/ui/label.js\":\"b53202faba05c9dd\",\"/knowledge-medium/src/components/ui/textarea.js\":\"d432553e6415de51\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"221be8b0c7cfb98d\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"3b8e403274febde9\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"43263ec1f4f944b2\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"0525081265c8222e\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"56fc92cc23909ca6\",\"/knowledge-medium/src/components/util/error.js\":\"12ef422c0da44a33\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"15c0eda842bbd534\",\"/knowledge-medium/src/components/util/suspense.js\":\"0cfef76f6cd4b084\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"75641f4202ea6487\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"fc03c69a2f23b5a9\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"45eb66c993be0fb1\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"d962e3d42e2bab40\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"181b720d0ea2e479\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"3a89ad280a54eb7c\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"6d357ad6b50b1e22\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"d4eddf0091e47c1d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"e1db5b7869e1f435\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"bc719d486b7906df\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"3fcc3680d231b085\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"6ed88f7162d3c168\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"2e8a43f71bf69d44\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"8f9846a40536053d\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"80fd2181ce23df8a\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"c2794857f15938e0\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"c30258a73db6d1c6\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"99344551a06be3e0\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"02939fb6328fb3e5\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"189cd854ce059ba1\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"16facd155cc31d35\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"9c457c830479cb69\",\"/knowledge-medium/src/context/block.js\":\"177a4ea207ef7c2b\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"86fadd131c7609dd\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"29887dae5cad2405\",\"/knowledge-medium/src/context/repo.js\":\"1f5bda5c4a5def76\",\"/knowledge-medium/src/data/aliasClaim.js\":\"fe55503d405991fe\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"6c66b1ee8654628a\",\"/knowledge-medium/src/data/api/blockData.js\":\"d8dab7873451e4cd\",\"/knowledge-medium/src/data/api/blockType.js\":\"8f3b89ba628f5a15\",\"/knowledge-medium/src/data/api/changeScope.js\":\"73d5ccf7e7e85c9d\",\"/knowledge-medium/src/data/api/codecs.js\":\"433630f98622c8b4\",\"/knowledge-medium/src/data/api/derivedData.js\":\"5a3d9a256cec436e\",\"/knowledge-medium/src/data/api/errors.js\":\"b7bd3a80333382c4\",\"/knowledge-medium/src/data/api/events.js\":\"3e5b82f92abb4447\",\"/knowledge-medium/src/data/api/handle.js\":\"f557bdf1298e00fb\",\"/knowledge-medium/src/data/api/index.js\":\"782e0754cec82e36\",\"/knowledge-medium/src/data/api/mutator.js\":\"a965f666e7ba0fee\",\"/knowledge-medium/src/data/api/processor.js\":\"6f0ad8d69b00f2e0\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"d24b0a0bc8095bee\",\"/knowledge-medium/src/data/api/query.js\":\"9fd6b50dadb16731\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"1bc32ab99e139c98\",\"/knowledge-medium/src/data/api/schema.js\":\"f557bdf1298e00fb\",\"/knowledge-medium/src/data/api/tx.js\":\"f557bdf1298e00fb\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"45fac22e1c3e3dd3\",\"/knowledge-medium/src/data/api/user.js\":\"b0b2ecbf539a5fca\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"fe1d356486d60840\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"73a7acc7b60ec335\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"ff6a76d11439365c\",\"/knowledge-medium/src/data/block.js\":\"3181ed89926f4c9a\",\"/knowledge-medium/src/data/blockCache.js\":\"3af285d5a380875c\",\"/knowledge-medium/src/data/blockId.js\":\"3d7e151e3f943a62\",\"/knowledge-medium/src/data/blockLiveness.js\":\"2786c7f0dfc88b09\",\"/knowledge-medium/src/data/blockMerge.js\":\"16bdca587405c277\",\"/knowledge-medium/src/data/blockSchema.js\":\"019514e9ae4f717a\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"4106a4555bd4f18b\",\"/knowledge-medium/src/data/blockTypes.js\":\"fcb73a5ac2a1d864\",\"/knowledge-medium/src/data/childrenView.js\":\"d17d04b77956f171\",\"/knowledge-medium/src/data/clientContext.js\":\"64b337dd59882609\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d7a738a072f1cf70\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"79776bcaa3b5997f\",\"/knowledge-medium/src/data/derivedIds.js\":\"4cb87c1d7d018004\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"d7f17bb059520e74\",\"/knowledge-medium/src/data/facetBridge.js\":\"28e848c64c0d3579\",\"/knowledge-medium/src/data/facets.js\":\"1c5098fe08f5e347\",\"/knowledge-medium/src/data/globalState.js\":\"7cb3857aab32470d\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"d0e0eb6ae7dcccb7\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"bf348eff49cd50df\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"71bb30cdd1777f6c\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"dd941588aa18ba90\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"ea36b76a589fa7e0\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"470ce90a3a4d5686\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"f6037deb5abba17c\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"22b67c2c2e534d4e\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"3671fa87fd4f8f71\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"e7cda5f3be40a158\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"1bfdff7424e5f9f6\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"c83eb411fc37141b\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"313ea5efe83f9c2e\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"cb52e2df66e8ea7e\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"126da76c72c52779\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"00f91d7774d40b83\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"e80c92e329b452ed\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"da40f565b28fa561\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"4271da7bf434007d\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"8ac5420de3754d9f\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"050d38f65140a73a\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"314f5c935d219563\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"9eef7d12a1e0ff9e\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"e5ecdc726820d377\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"b541334ade54ecb9\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3401be85b8fbdf10\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"95d2f8bba7fb7b9e\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"ad04c040a492f07c\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"bfe5723f227bf306\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"30921b895987f196\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"8969172733e8a52b\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"888d31269f9f28c9\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"6eb82acf218d78c3\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"652221a03d08fa8c\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"bebacde1159c326d\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"c25f3a06a8d854ec\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"f58c2b6705f91d0f\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"cf91152f72107bc2\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"0b3d9796cfb8b601\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"431cabd45429a3bc\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"301eefe38b1d8612\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"4c10a39ef6740300\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"728a63285cc6e000\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"6bd88833afa3a3bc\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"5ea64fc7d6d6d096\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"33e9b5529288d3ac\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"6feddd16a6418213\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"a271077fbe3bc08f\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"212a4e5334522450\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"4f4160106be96ceb\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"87299fab7e44baf0\",\"/knowledge-medium/src/data/invalidation.js\":\"f36350d01eb67972\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"ae766ebf4e19bccf\",\"/knowledge-medium/src/data/kernelPage.js\":\"d3466383fee73e3d\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"b0bb3b8429dded35\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"08427330e5ef6620\",\"/knowledge-medium/src/data/localDbStorage.js\":\"e5842d02b8f8bb43\",\"/knowledge-medium/src/data/localDbVfs.js\":\"d34d83dfb329d495\",\"/knowledge-medium/src/data/localSchema.js\":\"e587b14d787060fd\",\"/knowledge-medium/src/data/maintenance.js\":\"8dec40d04708e1d0\",\"/knowledge-medium/src/data/mergeProperties.js\":\"96100b491cca089d\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"919f2f14ac7ce2f3\",\"/knowledge-medium/src/data/migrationsPage.js\":\"1cc6a1aae26d4092\",\"/knowledge-medium/src/data/mutators.js\":\"05a38659a9c41634\",\"/knowledge-medium/src/data/orderKey.js\":\"df585510d5b945ba\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"8d733b4c2953407a\",\"/knowledge-medium/src/data/outlineSurface.js\":\"2f59751190ad9009\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"8713642332ff708a\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"c51973a26bc3fa23\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"62274c0edcebeae8\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"7a64680c22e4755f\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"0d23ab402219918f\",\"/knowledge-medium/src/data/properties.js\":\"34e1a57e93b460b3\",\"/knowledge-medium/src/data/propertiesPage.js\":\"84557dc16c164c67\",\"/knowledge-medium/src/data/propertyChildren.js\":\"eb8aabd10ce90b9e\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"b217154ff28b77cc\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"65db342a2ab59de9\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"551a2a06812e4402\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"d4d1a5519866f269\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"d6919d796692a456\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"b818379042368758\",\"/knowledge-medium/src/data/propertySeeds.js\":\"56fa67d3f168e4cb\",\"/knowledge-medium/src/data/recentsPage.js\":\"9bdf02b73ac612af\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"cd8377f041e728be\",\"/knowledge-medium/src/data/referenceBlock.js\":\"3d70dad866cb66e7\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"016a199141eabbc9\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"d0f22ba290eb85ca\",\"/knowledge-medium/src/data/repo.js\":\"4703da16ed75c6f1\",\"/knowledge-medium/src/data/repoProvider.js\":\"97765ccd9cc713d4\",\"/knowledge-medium/src/data/rowProperty.js\":\"b12b4e885eed6023\",\"/knowledge-medium/src/data/searchFilter.js\":\"975df214a2fbd49f\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"c05596ee5cfb97ad\",\"/knowledge-medium/src/data/stateBlocks.js\":\"c426dee79b4308c9\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"8c14ce6f73cf6ec6\",\"/knowledge-medium/src/data/structuralInsert.js\":\"c515f877f53a391c\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"26ddc28bfd328002\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"d0f12e764e06f865\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"794039948eb8e9a6\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"7055913b4cdbda24\",\"/knowledge-medium/src/data/targets.js\":\"6cd0d4a07ea6cc0c\",\"/knowledge-medium/src/data/typeColors.js\":\"9f398eeb4f841650\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e967459a25026176\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"f6b7f7862f48d162\",\"/knowledge-medium/src/data/typeExtraction.js\":\"aa387a16561c1a28\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"bbebb46ac4a75d11\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"b93cafc124903ca6\",\"/knowledge-medium/src/data/typeSeeds.js\":\"bf87298d69dc7229\",\"/knowledge-medium/src/data/typeTagger.js\":\"5e14ebd18b0c7260\",\"/knowledge-medium/src/data/typedRecords.js\":\"76a85ac3f474a8cc\",\"/knowledge-medium/src/data/typesPage.js\":\"d88a6c5cccc76675\",\"/knowledge-medium/src/data/userPrefs.js\":\"45a4c1cfabe5c880\",\"/knowledge-medium/src/data/userSchemasService.js\":\"0d569681242d8f9d\",\"/knowledge-medium/src/data/userTypesService.js\":\"3f1c2294077912c5\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"d032eac9ec7da7f5\",\"/knowledge-medium/src/data/visibleChildren.js\":\"5c4a012f99228095\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"908c3064fdd5e85a\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"f0aeb4581a87943a\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"3efefe1fc5b89c2c\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"47d4d08ce72ea326\",\"/knowledge-medium/src/data/workspaces.js\":\"77cf65ba937bab94\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"48070d564ec61c82\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"a5dc71fcc2b5334e\",\"/knowledge-medium/src/editor/atTrigger.js\":\"e36b5601c0734a3c\",\"/knowledge-medium/src/editor/autocomplete.js\":\"52308210c710a8c6\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"68adceac76890c83\",\"/knowledge-medium/src/editor/contentFlush.js\":\"28db9905fe793ad0\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"1592818dda941da5\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"470dd6b5035238d8\",\"/knowledge-medium/src/editor/insertImage.js\":\"acd066bd0e90591f\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"a68ebb5bf223f99a\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"d72a0092ff0c60e6\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"1eba9a76108557e2\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"f7f589f31ca59838\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"1f7ffd4d3bb3d0f1\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"4afb47e75a0a5db5\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"786066120586d509\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"22685bcfc98a9456\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"8ea5423e72b0d02b\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"8731f5fe84e3c247\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"c1e67f3ab1a997f7\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"51126bab0d88cf4e\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"901e672fac417a7b\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"fe5868ca39ca6a5b\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"39b43922f95da601\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"35cbf6071386f569\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"68518a5938684cc8\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"e3a2f41f27cf347a\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"6a41886e74f3ff25\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"14e40a997066bddd\",\"/knowledge-medium/src/extensions/core.js\":\"3474830345e674e2\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"1645d5c7717901bb\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"b745f569e64dddc0\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"42bd7f496fa5ebf1\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"54a659721100f2d0\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"f9ac5a030365903d\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"1d153ca5273e1a48\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"4c1836484da6c075\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"c03d4b75fa0dd66a\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"f606829114d65345\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"b3d2637474784228\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"0d3d545ab75b6932\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"07087431ebc17111\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"6da4c977a4d4df5c\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"6bae5c0abb05b867\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"793fcf12fed0241b\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"4c227352f3f17ccd\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"24862af8c3d81106\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"06ac1bcf284ccb55\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"7e8b08e87009b9ba\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"10c879b3276dfaa2\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"890424d22db8d70d\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"0565288e480a5acd\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"8e8d7c70f6c02bf5\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"bfecba185ae16204\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"1c161245fb3be0f1\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"ea29ece3e347d518\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"89f0117a510719e6\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"d20acc5544a39f68\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"42883a547dc97e55\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"b11e1d8d5e2fd304\",\"/knowledge-medium/src/facets/facet.js\":\"4a6eb696cace68d8\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"f22682bef7984d73\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"9fe85af006a0547f\",\"/knowledge-medium/src/facets/togglable.js\":\"506cf7da2e821904\",\"/knowledge-medium/src/facets/variantFacet.js\":\"d6e6d3431baf2299\",\"/knowledge-medium/src/facets/verbFacet.js\":\"079c7d551fe5c9f1\",\"/knowledge-medium/src/hooks/block.js\":\"6483518c1b11b874\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"8e3d77017e48b5cc\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"39dbd57f249b67a8\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"c70b2c093da6ac0e\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"3aee6079aa66b772\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"08cf0aa334e3ac51\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"74ed322109918d6c\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"09d67cd6c648e535\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"115efa4dd24488d7\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"5b566b75e497404e\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"dbc0399ef0ce315d\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"5b57c42bd8218f50\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"ae0acd09b71554bd\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"1ff3a745ac7ae027\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"05bc8a5451056f9b\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"a911b55602c894e3\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"e285a09a03d18ce2\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"4348c2922fbe696f\",\"/knowledge-medium/src/lib/utils.js\":\"f072bfca080e17ff\",\"/knowledge-medium/src/main.js\":\"d5f5753ad7052df1\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"daa2f063c4297b18\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"6f412704f4a2a2e0\",\"/knowledge-medium/src/markdown/context.js\":\"2a89b932b0f6a437\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"e1a441f02f4b867f\",\"/knowledge-medium/src/markdown/extensions.js\":\"9e80fbf606939439\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"c2e2323ec388f51b\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"ef22a0f52d1fc120\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"14d304c9ce1ff278\",\"/knowledge-medium/src/minimal-editor.js\":\"ac8001c9d9b3f211\",\"/knowledge-medium/src/paste/armedCut.js\":\"5c6181c8743a8381\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"99ad0210d4f9de1d\",\"/knowledge-medium/src/paste/clipboard.js\":\"0c1582778ac8803f\",\"/knowledge-medium/src/paste/decision.js\":\"a870eb82693a1984\",\"/knowledge-medium/src/paste/operations.js\":\"b590836d704de4ed\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"2a9b01ae8645574c\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"ae20f596be8231d6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"d928c4f20fbf8f58\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"dd5ce4bfa92a6b65\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"117c0715c74cdf3c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"71bd301a3fd5fa0c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"f54c30fde48283b8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"0765d6f04482ea06\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"a0a1e9cf0dfdc3d9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"441ca7a77aee8942\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a8cbc20111e2ef32\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"4025aed3180dadda\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6a010760c38c1689\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a21a902623187c0c\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"9a481f8ef88b848d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"586ce683f9397a85\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"3fe46e665330d901\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"8fe30011ef78f82e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"4b601aec35509064\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"a4eafcc3b50767ed\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"45cb76325d231c0d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"26e5ad716c87971e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"2352d49c58373413\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"8a9c446a5a852644\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"00b579c3becbe044\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"6d832dba049bb65d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"31e3aeeb2d4b5e50\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"7f24bff0ef7a3670\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"88e79fa66aac6c5a\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"cbfa2803a7b52b3e\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"cd35085140763dfd\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"a08253f7b8b833e0\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"562a1b4cdf5527c7\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"84d0d25eddc28810\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"bad3b7f960646867\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"b131e404291bc6e3\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"a36335974f694e99\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"0a8cd0ac40f9338a\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c1679852738cfe99\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"2e5522ce16d2306f\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"fe1589b27e028f10\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"2b5c577d0622e4d1\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"3628d4f87375e59d\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"046f34a6fd827641\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"c63e25d4cdd4e82b\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a50dc46b80cc0966\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"a502291efb694056\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"1bf8a0a8360ae8cd\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"3143b3ef0f30e6b2\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"05faaae5cb5de230\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"c1161e79271bf40c\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"8d664c0196dce9a5\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"e045a6d02f37b68b\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"a2b7770ad0e534c8\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"06fad5cb70a1f711\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"648e62746e41b222\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"093e7acd90f7c50d\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"d88dc33128c9e462\",\"/knowledge-medium/src/plugins/alias/index.js\":\"6ce7a997cac9a3b0\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"3cb2aca3d0d2251e\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"0bab4828d96e5448\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"27fa63a8eb62fc77\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"70d329cbec39f7b8\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"cf9bbe01c78db7c8\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"3c9660e5346e6509\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"49cbde0f36b24569\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"f7e6ae4055a4a4f6\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"6edc4f8f1d32a82e\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"f856a322740914d9\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"c669ae9cbe386d95\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"31c737a44b0764c3\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"08982be1648d15df\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"f504170260cc6454\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"1a5003aca2be414f\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"adf605d47285a9ed\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"275ad1a5da9575ef\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"5cbd5b990e580cc0\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"1efbdf1886f2d09d\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"5557f5590e2a70c9\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"a40b8fa19d24e5cf\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"8126677874d28612\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"5f6d86d9e2d1ee66\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"41ebb524eace8b84\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"85f5a40f4ff16d1b\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"fc0d89c92eba9cb6\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"ace2d659140af090\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"6389f6f13ad8f6fa\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"f7a56933c63c0e27\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"db16a9eaf2d4f61d\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"f32ba59939737e6a\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"701b914963265de4\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"82a28e6c753df7a3\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"f295064077b2e2dc\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"887b7cd62ce78d27\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"c841c62543be385c\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"40cc047407974d8e\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"4e3e7e73b7665635\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"fea2a63e4f52b331\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"e8ac3d307eb2fb4d\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"6adbbe0e8812934a\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"3085b086a87054cd\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"bdcabd572b61bf2a\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"ea2f20e227623e6a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"5b1c3fee98b802b1\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"975901fdb237b390\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"97c9b3870a504bf7\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"a1237e272052bee0\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"9703852d3878ed7e\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"6831eea6f4e802d8\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"57593470c3424ebb\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"b496c41705dbd756\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"88427b26bd0ae2b1\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"969f772edbd70daf\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"338d4a8b01b2d8a6\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"566d5996cf347f6d\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"351c4e73c8f2c270\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"fe6c0ecb874fd84b\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"1bad7c911a51af16\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"2fc18f99c9ad9f77\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"6764af44d9385c9f\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"c614f6c3649e67e7\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"46e709c06e820790\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"9f9bad170d85eed6\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"18e18724767df551\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"ec8bb55ad86860d6\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"0e80063672113edc\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"1005238108abccd8\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"013c89964534e394\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"4871ef16237fa336\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"073b61ecf0fed16e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"d67ba7492897ecd9\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"8f42e543bd58fe8f\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"58bbf5b0921e2372\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"e54175a486c7ae92\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"ba17c010a5054e3a\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"13982f4ad40a5c19\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"cd69a72f878eb602\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"05a6ca015c16d448\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"42f2834dbcebe7f7\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"a1530f5607aa2b12\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"863bf6c7de4852a2\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"ff329d5f4ba4a9db\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"49051edafbdd0c3a\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"da0a2c141d384873\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"3ddf98cea141bf7d\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"f65f05287ca3fa15\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"b50ea70c8d9c6050\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"d7f8a70ab3731844\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"0f2e7bef3ba9487c\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"bc76c8463cb83c4d\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"43eae2a88f393cfb\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5c865a85055edea9\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"08fe288a29c976db\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"72254a0cb1d026c8\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d193c17699ba7841\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"36b79821443242f6\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"9d89a1f69137a181\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"cdbb079cda74dabf\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"5d17cbb7b7cdc876\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"d8f79ba5841aa1f1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"525795f5a4ff7959\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"596175f9f981b41f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"4b99e1c7a2b055ff\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"27918026b78c16ff\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"d159088828cc8d3c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"93ee625f29d838f7\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"9a47557363aa44ba\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"a72545e91aba6f7b\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"1100600c8d7e3a76\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"e6964e25507b6bb2\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"aa0da7b5762e9df6\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"fc97be70b5c70282\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"ef785a3ff8a1dbbf\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"8fa50e557257e5b5\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9e02c73b211a402b\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"b25141504419b621\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"06171070e685bb61\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"516a01373e8d4b12\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"c12f47e14b7c40bb\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"6f26a03ad1f03ab1\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"1068b625eaa8fb1a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"c7ba684efd70cf8b\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"268f9ccd5ded3f59\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"bad112e89491d039\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"bec9162b88e7b33f\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"1381b17f85951061\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"7d684d15e2982da1\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"49c0cfb7677b8cfd\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"cb22a7d6921d611b\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"575f6321216269d3\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"ffd9bcf2e17d002f\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"4e70f88cad29152c\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"6f69427b862161c4\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"3c1c6b081d24338c\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"612f5735d5839d2a\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"d6304d8a6fcaad17\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"22aa37b6bc33a209\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"443f1b2c4f84970b\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"09306549219cd59b\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"89a509cc90366409\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"cb495c2a1a173f76\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"26cc9bb4012c016b\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"cae3e4bd1b11b6dc\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"853add5a138f81d5\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"0d8e70de2a7bb725\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"1208009c163cf2d0\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"5132cfc6e21ab11b\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"ab1d75939140f887\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"407182cabc816bb0\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"3545b5e9dc6d2cb7\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"445c7f761c43da6b\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"5825c9ebeaf0dda3\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"22c7f4998e0afbc4\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"d72cc9d7c3213905\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"20d4dcdc12d1786f\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a50a72dea8261b99\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"93095716e8285cd6\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"c4cc9d95316ba538\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"52cc59ea645dec20\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"df1947e812fcbefe\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"278019d8b676fb3e\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"45453cc17bf55f75\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"b773913a0cfb85f6\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"1721b501b6337b15\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"e29d9adaabb1b7c6\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"043ea644bb1e3811\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"a69c896867d47279\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"e47efa59ac03a5f5\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"5c66b88d9a0a6ef5\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"c0651bf421554788\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"9740a14c0c72a11a\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"f06da7c9a999ee31\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"0948bb23cf4561ce\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"d64ba60bb93e4192\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a8f8322f7cadab72\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"d1963b814431070a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"fe959807cbdcfa72\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"278d23d7eadf4e7b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"5ee35b3af42c3f6f\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"5981011b36275d63\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"5d5cd02678d30ddd\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"af271882fc604487\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"8413a6e1b801991c\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"4593c33b6c96cc29\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"8cfd3bde844c04be\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2909fe38ef9b256e\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"33f31362663d9e7f\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"f370a5b8d457ac6c\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"7dc21b8d8fbda386\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"169e5d42e630ab1a\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"8b57bee0a64a9c96\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"28933659e63a1c7e\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"c8694715ff33c104\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"6e1f388c6fdf5ca6\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"d887d010bb512821\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"f86af28b7bf98d61\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"ac98a0421ee35163\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ff79c77e119f9b61\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"ab6c508c9eae5e25\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"83038a22e5f53273\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"b4b86993dc4fd6f8\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"587675c7a2f1edd5\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"a068cdc0e765de08\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"22f3fc823b25b23b\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"195d1f48f982a33e\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"ee7d4ce8065cd1a7\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"8a288282ee8470bd\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"f9ce628fb7bccc1d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"a8f148af227beb61\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"c852d24a2c970205\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"7c2283f14ec3032f\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"62ed68fe4142b85a\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"0f65b6e42f93133e\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"96af52bfcc68e4a4\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"5045b0148347b25e\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"d1db642b49be1609\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"481e7204bb74f4d6\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"736b8c470c223b33\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"fb3426a1eb8e0ffe\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"2e9d7309a96c3bc1\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"1914a08171ca4b7e\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5ecefcfa6a9b37ed\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"1b7a6fb141521d25\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"cab79eaf1f711cbb\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"ad710609eac36b7e\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"51fc363ebe410692\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"f45a29eecabb8056\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b32363a7588cd1d1\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"5a5fb020a57e4a7b\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"e7bc7420c6e8da8c\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"064f8c6d27309d93\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"9a735a7d0b7499a2\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"a10c3516ad8ba030\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"21fa20abf0141117\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"55b9b7886ecf042d\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"92981d1afaf8aaf9\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"187b16bba865b492\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"3b8f1819e863a9fd\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"1df1c1fd79d71385\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"632ffdc806b99f5b\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"7ce8f54eedf31210\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"81140077cf16065f\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"67b4aade40e78a2e\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"3e83f5e5f733edb0\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"f56507dc01b6fa86\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"2400b41f8bfd1411\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"15987367f15783b7\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"7ae83f8eafe99f0d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"70304246bc7d92c1\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"af07efd9374038c6\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"b4061f68900dbc67\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"21bf7efab1cf4f47\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"2fb477058a5566fc\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"8a960ff70a808e28\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"a4278ba839d77a37\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"dbdd76d177c68fe2\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"041737338e2b6558\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"0d97f42d7b2e4d2e\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"09c0540fe6d514d1\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"17bdcf1befe6ea12\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"3fcde05e4d57a423\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"6d4a870934fffb19\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"b09a3bba0f58d0bc\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"54476546d4b732fb\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"9d82c2f0b8655e3b\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"620c1a374f1ebc57\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"c5cf62164edb4d99\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"1b4c1ee03dc328ac\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"6ab486008de70834\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"838d8d7cd74a05a1\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"20ad89eb9ee7cbec\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"ccb010e4ca5e721a\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"845bfec4d0d9302b\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"a55b2bf7604b3821\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"a5a5bdc7cf1b2117\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"fbdd64dfb75b5559\",\"/knowledge-medium/src/plugins/geo/index.js\":\"d0364801c361440e\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"58b63a029917b3b1\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"6510b9c4562f35b4\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"8351b32770820935\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"fc10245dc91cb1f0\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"15d85be5f2e177a5\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"eb90818d9bf99763\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"e7470be6093f2da3\",\"/knowledge-medium/src/plugins/geo/query.js\":\"9e7bd7c2838006c8\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"6bac8291d8ea0288\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"b2982411e5cc1826\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ad318484fab3f7ac\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"a87b87d225007a32\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"035edc74f8479db9\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"7834df02d80941ed\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"32063c51596dffe7\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"ca40b03e75e3e08c\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"2b7feb2e568bff4a\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"bf90ae73787e5e4c\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"7159140a55715865\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"5afec1df208882dd\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"e8afe2497bc0e376\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"c6047c3fb45c0739\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"6805a9a60c9c3675\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"f78c85b3e867ea5b\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"7735828ae5e09f72\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"8fde2ae0d0f964ab\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"7abe400de5600b83\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"bb8ee453a1ce1795\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"4232bd36ba2a718b\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"8d907a68ca7d9021\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"c5d4a74fe3155a26\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"fc2d9a272c6061e9\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"a59016e41c26189e\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"0eb908ad85a3e5a6\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"2541ddce99c21088\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"f7eb9e6438eccc81\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"c0b67085c2e5c688\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"5f7b181719e5b482\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"4c79e2f33b46a3fa\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"ba06551438c43a2a\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"7b5ff50d5921b2b4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"263b69bddc016597\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"6f82274a35cffca3\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"0a6784378d65a42a\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"d6de4252e794ad1f\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"5bbdcbbeeaca4c87\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"75a174a31b13fa41\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"01e4b03f4fdf7065\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"f26503cf3d08c797\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"0a30eaa0ab344993\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"093b72dc54ddb12b\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"bf4d489961732a1d\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"dac052bad1368c17\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"e5700ec3ff56a466\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"b034725fe9a64fe1\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"ea92af8b85c9d9c2\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"f0692e909d9848ef\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"1ae21311ab8327dd\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"97f651cbde364b59\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"bd804d011f156f3f\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"5710de858eb2fae9\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"9e7f29664eabc685\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"4f92cf2341340de5\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"12203fba8521e32a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"b484486ffbba9f85\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"73ba11cb847ccc38\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"de49dc4c38fb4ac5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f4cd804fb36a50c6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"5354bb544b3cc91f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"be5e86bfb8631cc7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"61af06eef7158abb\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"121a55d9a5613a3c\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"5ab0e961eb5136f9\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"14b3d5c119dcbe5f\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"86e13eb4df750bcd\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"bb4540c6144bb9ec\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"a66a7eccef847645\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"0cac741f8aa82cd7\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"b6ccf40bdd7fba74\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"4181a9dd68f30e47\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"c9e0871fa5b43edb\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"d26845e61cfa1d41\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"e1daa23e06852661\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"aa29f4ee84dcdb4d\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"3955d8163b4f2a05\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"175e960dc7f696f6\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"0e2fa9d8ee770ae8\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"4706cd7178da8454\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7b4ea757f82c9d51\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"4ddb73c914b46201\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"5f1ae174d8ab5440\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b8df9f83b3bd3aeb\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"41b23e94a66404f5\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"505aedee5383678e\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"05fea784f8204710\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"fef26caef0b1fd94\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"b486bb2d7b79900a\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"e369e40f2c1d3c10\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"8c0ab32401ce9ddc\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"15696c7d8c6e9b38\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"e7a458a25a77dbd2\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"0d802765ddfbde2e\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"83c1b736c2472bd2\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"90bdfb432f992d5e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"02892849ff1c7a22\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"fa3e9936e75e4016\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"06dbee4b4cec02ca\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"fc5a984adb25b41a\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"dc9b237b0b2f45dd\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"337d23cdc69f18a3\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"3510ef18cc0b63f1\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"1c78ae6cad3f35b0\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"3a29480a677e1b3d\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"c491fb49b60cba07\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"8a48e3e9da72b805\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"a1d51c3a12e2b6f6\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"e6369431e830a357\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"762e4b8ad90076d2\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"decd5f313a64a786\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"51e87f5a178c2fad\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"67b57b8025486c6c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"6213f3b5b2917a1d\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"4a956060caf5ea4a\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"1d8be30617a1e7e3\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"e357ed4e692c8a9c\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"bc4f6940604ba710\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"9e4df130b3dd2241\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"a27ee03ca0bf05b1\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"fe61f6e17d1abe96\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"f77905cb771bdf60\",\"/knowledge-medium/src/plugins/recents/index.js\":\"e5c4073fb1ab65f9\",\"/knowledge-medium/src/plugins/recents/target.js\":\"8cb9ad95b5891d15\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"97e962c2e9baa26f\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"7b3edf6f5d9ea87a\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"11f99d0914519db7\",\"/knowledge-medium/src/plugins/references/index.js\":\"81b92bbea22948d5\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"f8474357b9cfbbd9\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"407e7d328a0917b6\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"3d6a6622d21bc1e3\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"7e0611d26bfb8378\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"990213dbe55606c7\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"1a914bf59b12fde3\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"08567206d8b368f3\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ae4a5b9ee9c8638b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"5ce178b3a61c1019\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"fe74692243e3dc4d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"80c8b80929f5dc61\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"a3977b3c7c1c11f8\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"3b3bf3504f48abb2\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"a2e4985d09b15be2\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"01debd602f95bb13\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"b76312f33b9c1ac7\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"e390778a0e2ed2f0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"106d9274c56471a6\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"bb7fd957d3abb984\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"6f8471d09ba3e5ba\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"a28bd015e3d2cad4\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"67c8de43f4cf9056\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"1f79387c586961bb\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"1e45b4eabb7bc208\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"63c78e7dbee129e0\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"410bb5d5c0a8c6f1\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"a3dec9d874d1f9bc\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"ea83077084cb5782\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"0b156ddacd515ed8\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"bd6acd9147bdd3a8\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"b0f7f484c818d7c5\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"4928d88bd0128ebe\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"db81c7093d0605a1\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"ea7726dfd299b193\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"464e9523fee3b7ce\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"2da499955c9f0b40\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"67c667ec6a1a0911\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"38be376b003fb933\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"5aec691cd0d51abf\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"a7ac7662ad3ad5f8\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"6835b35237f330a6\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"ddfff12cd38a03a6\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"30b6b8d748f92f0c\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"9b128bcf134d9971\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"46251e1281ff50d5\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"2c91187fc079e4bb\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"3cdd7934c16f442c\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"f0543d936141c279\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"a10125e5b95dfd9d\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"3e9c1c9cdda80f18\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"5ebbe4182b160ba8\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"edfc0a3c870e9432\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"3cd77f00e26976ba\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"fcc8fae02ed85080\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"2439f98c5147ea6d\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"9ecfd4d5fc60a0ce\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"88e84156d90a9745\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"5e1bb52feba311dc\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"2f6f7dfbe5b8ffb5\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"6c52b39f631af858\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"e82ab5c2e7af3f7d\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"678e0d54564af453\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"d4e3f80f646c9918\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"f938e25e57a644f4\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f423ba6bbcf8fbe8\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"cedf041935e0ff83\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"63fa849e662ff1bc\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"ff353046ae4b3067\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"a67c7f59ec51f08f\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ae1fbd0fd7cb3f4e\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"2c629172e45ced2b\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"4e0a2681c94ef027\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"4e77869eac21532d\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8f05f6eef9283c68\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"7aa8921e1dff3f79\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"532c545c7747abc0\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"854ebaa91abe1d4d\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"8cba815a57b28833\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"5a5672bfcc6efdee\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"06369b62b97d0222\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"45ba9c0fa879c44b\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"322e1c4a15fd117f\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"21a4856adfef597d\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"aeb5114f89f2122d\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"83e7a3bf4404283b\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"3e0ff218c9487051\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"302c3640f217403c\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"b9425b491c68afa4\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"a9d78d2bfab29efe\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"05c5e00dd664848a\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"7d49b4e63e46f778\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"14de6b2a6755e1ac\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"1a084fcd0f262bf7\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"fea0f9d38b281d3f\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"f76124edfbc3f9f8\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"3d3c07ab637ddfd5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"e8032a14501c9bc4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"530a7714c6afab8a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"321a22c8f835aa33\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"7e2699ad6694ec61\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"c79b77cb80acc432\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"7f7102c281e731b3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"abe462c8c5af5ebf\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"0ca84f29b6009aed\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"fb88eab4e51cef66\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"0d617b8f23b80c9a\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"77095ed3ce7d1276\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"942258c5f882f125\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"3486af3720f86666\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"e1674182f08e78bc\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"331f04f677ce62ff\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"6a46676106ce5c61\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"ce28c7cdece25526\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"52eb29834252715f\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"7416570e01bcd8f5\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"fc95f77ffd26ad57\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"669166382e45db63\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"1a58f746ff907183\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"42fda83c55a2480e\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"464018827fa0498b\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"107833efc88dcedc\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"46b2f80a33d40dd9\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"11b8a550f64cc75e\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"6b843352ea60bcb0\",\"/knowledge-medium/src/plugins/tables/index.js\":\"bf20e5b59bffdfd3\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"d5565c83a9e6978b\",\"/knowledge-medium/src/plugins/tables/model.js\":\"a064fe69842e630e\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"bd66b1263efcd17e\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"75827623f3b6ee73\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"09291411c154f59f\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"0fd91014d404aca0\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"38d6e8e38221503f\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"0f3d2c7c5586fbc0\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"feed5d7b44d175af\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"df5df929a39692e6\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"c5da9af125c199ba\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"cf6de1a216910591\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"b0199136bfb6ddba\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"4ca87d643de80384\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"d98d0c786b6080fd\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"dd9d030a895522d2\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"c8c42a6e5c96a86f\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"c134377fcf3cc70c\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"29d036ebd22f30d7\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"8b4e4da2f8c8f431\",\"/knowledge-medium/src/plugins/todo/index.js\":\"825ba766619e99e2\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"560c59ad59d6f43c\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"f0a70e82dedfec7b\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"854fb68ff43e5a30\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"4ff29c9edd5e7099\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"8294aecdf8d72e40\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"fa13c52a7fc08086\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"af55899e3b04b87f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"5a3c98de772c3080\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"611bec4f0dadb9ce\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3ab70a4b12c51548\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"b390f9ebdf1cb7fd\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"f58a8f1dd48a922f\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"fa740c9ffceb41db\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"a09c0a0a088c3109\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"c9bea46d4c153cf2\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"a3628f7a1abb744f\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"c3c6b50b2a8a1032\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"8cb0290ea6c7feb4\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"629b0cef9c7ba018\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"24b73f6c07c5df51\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"fde2d4398992b7ff\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"1124f64d377d1786\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"77d52c2c6f0eb9fe\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"d013de74b24f9a82\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"bbea757224c0da54\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"6b9e8972e5f16118\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"1742cf40d51ae1b9\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"cfbdbe6a0b810c8b\",\"/knowledge-medium/src/registerServiceWorker.js\":\"ec41d22d8202e9a5\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"714d102b63fc6c73\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"ff0b0dfb8cda67e6\",\"/knowledge-medium/src/services/authStorage.js\":\"4a471cc8bf32223f\",\"/knowledge-medium/src/services/powersync.js\":\"345111b3f7ca9836\",\"/knowledge-medium/src/services/supabase.js\":\"417a9ebe2bef230f\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"412a53fea4c125fa\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"8e9bf0e3d65e2d73\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"8ac805e528988696\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"f12e13d1723414a4\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"261fc40c15db78b0\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"3f4182f21d11acad\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"d361ec5405083a2b\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"64e1d607a10558f7\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"b87cb1c505306610\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"c284226847b32302\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"d87d358365605210\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"ea33f0d4a2df2db1\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"680f31041fa14944\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"e230ed0a9b48e95b\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"2a089759913ec014\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"9c36914697a37cd8\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"604c007c29f973a1\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"a32e9e8de4fb93db\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"dc027613332d4a3c\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"e40f1418645f62d8\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"3e3440cbe16e0104\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"5effa90476c0f2e3\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6694bfc46a04e6fe\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"66a90d88b62c3a10\",\"/knowledge-medium/src/shortcuts/types.js\":\"19eabe2eb49e3bce\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"639a74c966ef52ec\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d4156cc0006176d6\",\"/knowledge-medium/src/shortcuts/utils.js\":\"7a471ab3211d20f3\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"b09bf0e4b61ff39a\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"c8bfc437b6e87554\",\"/knowledge-medium/src/sync/byteTransform.js\":\"0edbd6ebe695045d\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"6ea9c344b1af6dca\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"b7b6c7379ed4af73\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"533ccc5bba0e9ca5\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"c60b1ee64c030f0e\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"1b15e2dfc14cb5f5\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"01e6f92c98e82331\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"6ededaf5195066a4\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"ca26ae86e7e4c615\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"211e8af64df4100b\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"b90f830f1e8d8228\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"f8c99ac96accb222\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"c23327b254e0b878\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"6a09bf757d0e93c9\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"7dd8ab88561fc9f7\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"c7671d0168ceb192\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"33f774edbe12ee5d\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"7bee98ad85ba36e7\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f5807b82f3d5f8ac\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"8d9991427f51e139\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"cd8a1cd936f247d1\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"07603bc18672d9e6\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"5a9a087d82c7c9aa\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"7de6aa52041752c9\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"8cba06b446695a2f\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"d612a61ed8605455\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"527ffc9cf442ec7a\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"f71928cd83a40e3b\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"8c34702bbc69add2\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"680cfd89a5cafe76\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"90a2ae62342fc5f0\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"fd26c21637d17ccf\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"ed7dbafa1670ea2c\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"77090f8584ab0b63\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"3253d55447040f3a\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"50e0ef49a0f313be\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"5ff9b2a3f0f00665\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"bbb2ec1fcf4b85d2\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"b3422ab73243986d\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"60ffb0fe91ba102e\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"a0784bd22431ec90\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"67f210eab18b47e6\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"6a1868585fa376a6\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"6f9fb29e0962db85\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"596b5e73703a00b6\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"bc6b61c2ed3a0df3\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"0390593546d69b99\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"1f96da653882037d\",\"/knowledge-medium/src/sync/transform.js\":\"5e31217539e931dc\",\"/knowledge-medium/src/themeBootDefaults.js\":\"39a3a585dd814f79\",\"/knowledge-medium/src/types.js\":\"fc8b5be57693f2fa\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"d33bb43ec1c0bcf6\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"80c0c73e3f0ff8ea\",\"/knowledge-medium/src/utils/array.js\":\"617e874248997ddc\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"29b60353bf08ce17\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"1c2973a5da50d2b5\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"fc880c5d035954e8\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"c133c994b61af149\",\"/knowledge-medium/src/utils/callbackSet.js\":\"b51e92eee51b5ba6\",\"/knowledge-medium/src/utils/clientId.js\":\"7e57393642387376\",\"/knowledge-medium/src/utils/codemirror.js\":\"5439da3e2acbe21a\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"42012a8e04abe8e0\",\"/knowledge-medium/src/utils/copy.js\":\"64249644cd793a67\",\"/knowledge-medium/src/utils/crc32.js\":\"e864467b53614374\",\"/knowledge-medium/src/utils/dailyPage.js\":\"6230f51a01fb5bfe\",\"/knowledge-medium/src/utils/dbForensics.js\":\"2527ba925222dc0d\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"2c5ad907ea481c6a\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"8a7ef0618737f96d\",\"/knowledge-medium/src/utils/dialogs.js\":\"3c7588da9d58b276\",\"/knowledge-medium/src/utils/dom.js\":\"9adb2508e9760941\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"37055930949a55e7\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"89495febae84385b\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"034b74281b1824be\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"318b55761c4fa7dc\",\"/knowledge-medium/src/utils/flipSlide.js\":\"3b25e970842af411\",\"/knowledge-medium/src/utils/fnv1a.js\":\"5072508462aca809\",\"/knowledge-medium/src/utils/formatBytes.js\":\"a73fb5eab88c49e6\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"6b01d7380f5f2da9\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"5356aafe50b42151\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"8089e27815045fa0\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"296165de14d5c254\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"1a8a38a1aebd3e16\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"ead05e489a23b576\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"930b96621c5a25d0\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"fc97b7cb7eca5bf5\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"9124bb325ed67a84\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"97e9d8d5516b01ac\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"e83272af6b44e34a\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"95e6b43da821a4d0\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"ec99db82819d11b1\",\"/knowledge-medium/src/utils/markdownParser.js\":\"c999791b91c40509\",\"/knowledge-medium/src/utils/memoize.js\":\"f5bdd88ef6bd267d\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"b156ddb0cf6fe490\",\"/knowledge-medium/src/utils/nameList.js\":\"07c5c8543f1054d0\",\"/knowledge-medium/src/utils/navigation.js\":\"32b3378af4eb13d7\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"30e42c93b119ae10\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"ef49098552ff83de\",\"/knowledge-medium/src/utils/panelClearance.js\":\"faa665a236cdec4d\",\"/knowledge-medium/src/utils/panelHistory.js\":\"5a54a7de8db45737\",\"/knowledge-medium/src/utils/panelLanes.js\":\"59f696182af6a7a5\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"9d861155baf1b2b7\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f9ed7a09c48b0ff4\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"44ece2d9e3169dc2\",\"/knowledge-medium/src/utils/platform.js\":\"8af7319c674e0194\",\"/knowledge-medium/src/utils/pluralize.js\":\"e3165bfb29a7ff76\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"7fb7dbfdf3a19bd8\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"e9a7b73a612f3f90\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"a69403b56c822887\",\"/knowledge-medium/src/utils/react.js\":\"3c4acecf3d5e5e98\",\"/knowledge-medium/src/utils/relativeDate.js\":\"a876b93ae9b54eca\",\"/knowledge-medium/src/utils/relativeTime.js\":\"48a437c18c92a527\",\"/knowledge-medium/src/utils/renderScope.js\":\"40c81689614844a3\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"6952118c6ec7b4e7\",\"/knowledge-medium/src/utils/routing.js\":\"7cec23a1e1f8db0c\",\"/knowledge-medium/src/utils/safeMode.js\":\"11a60c15601d1d29\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"a7bd8904c4e875d0\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"5a2f01416e62fa70\",\"/knowledge-medium/src/utils/selection.js\":\"9d079cf00caf635a\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"80b257c7e016166e\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"718a87dabba81885\",\"/knowledge-medium/src/utils/state.js\":\"0fd851a6505289ef\",\"/knowledge-medium/src/utils/string.js\":\"b53cd2a466960d66\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"87d1fc46b227fc25\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"cbf899049daa73f1\",\"/knowledge-medium/src/utils/toast.js\":\"30f4243a68fdf72d\",\"/knowledge-medium/src/utils/toggleStore.js\":\"e482bd6e7fae8eb4\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"c538e1caf1636a1d\",\"/knowledge-medium/src/utils/userActivity.js\":\"4e12a42f327f7f62\",\"/knowledge-medium/src/utils/viewTransition.js\":\"ef902409bfe0d2ce\",\"/knowledge-medium/src/utils/viewport.js\":\"6568775f0ab9ef4a\",\"/knowledge-medium/src/utils/webLock.js\":\"bfaace5376a64d53\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"9099c5ed4edd6ec6\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"2682b23885a067ef\",\"/knowledge-medium/src/utils/zipArchive.js\":\"2e6e10fd1d40623b\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"e32bdbe3491eabba\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"5cff79528a0e8ef4\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"2b08d85ac5d6d943\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"f7b239c1f73ec3d9\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b7ae7a67b753a3eb\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"74b48c385d478908\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"10637f2104f36d28\",\"/knowledge-medium/src/vendor/react-dom.js\":\"d1bd14da91441a3d\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"5c0e868b372f6e75\",\"/knowledge-medium/src/vendor/react.js\":\"60b0c43c5ae3fc61\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

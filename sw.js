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
		buildId: "705233f83478-b412d348",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"39f48d8987530318\",\"/knowledge-medium/index.html\":\"39f48d8987530318\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-Cm0qMe4g.js\":\"1bf859f1d9df1870\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"ae51b841b6f9105d\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DcQPQlpa.js\":\"d23b5109643ab5b5\",\"/knowledge-medium/chunks/FacadeVFS-CNxuxM0y.js\":\"701a11744e659df5\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-C2aWAY3q.js\":\"416abe44719349aa\",\"/knowledge-medium/chunks/MemoryVFS-C0WuXMP-.js\":\"1509652d6529df77\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DfsmoCpW.js\":\"b0456b79adb40f86\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CLYuKIWl.js\":\"f5a32f86d9abc283\",\"/knowledge-medium/chunks/Preview-gZSeaHyA.js\":\"b452919118e50fa5\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-q_4gNZwf.js\":\"6ffab5e5b3c5a8a2\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-hzqSX71X.js\":\"f3040463728066e6\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-COMaWalt.js\":\"f9a6cde59ac7f27b\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-B5U7ZJ8_.js\":\"23182f715d16ee8d\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BGJWDfhK.js\":\"c88ae9300884bda1\",\"/knowledge-medium/chunks/react-BYtuk_Cf.js\":\"4de033f211fc2414\",\"/knowledge-medium/chunks/react-CJ-2i-ps.js\":\"595e541ea2051d39\",\"/knowledge-medium/chunks/react-D-bHKqyc.js\":\"628eb1a806dba7d2\",\"/knowledge-medium/chunks/react-D3dVXGh8.js\":\"e9ceb5ccba5b52d7\",\"/knowledge-medium/chunks/react-FNdIVePw.js\":\"310a34d627deeb11\",\"/knowledge-medium/chunks/react-XE73k0N8.js\":\"a39ac39d255fbf30\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CX8acDAO.js\":\"fe33c3b914e97039\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Yqi4AJAC.js\":\"4d2fdcc79243c22a\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DZM4t_nW.js\":\"a7ff0feb51d4d9ee\",\"/knowledge-medium/chunks/react-k6vGM4lA.js\":\"41657c2f98da8a16\",\"/knowledge-medium/chunks/server.browser-BhMlJVOo.js\":\"9a9c0958a4fe104b\",\"/knowledge-medium/chunks/textarea-C_vgf3Tf.js\":\"85f4abb83f91dcf2\",\"/knowledge-medium/chunks/ui-CylVpWPs.js\":\"4686d2d1fa25574c\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"fec9f37e07262612\",\"/knowledge-medium/src/appUpdate.js\":\"9373742d0adfb361\",\"/knowledge-medium/src/appVersion.js\":\"c64e7ecbbea374a1\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"7b7a233568abe16d\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"31e035154fdfdc6e\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"4c2ece8be0af4043\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"88da2870a58b183e\",\"/knowledge-medium/src/components/BlockComponent.js\":\"10eebf665ff41e01\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"976dfa39993a906d\",\"/knowledge-medium/src/components/BlockEditor.js\":\"d38b296b9c4c7079\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"35ef6ff916195a78\",\"/knowledge-medium/src/components/BlockProperties.js\":\"787c5924a43ce13c\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"bafabe6c02086939\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"1f8f9dbb3a56dabd\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"262b293b6f432bb9\",\"/knowledge-medium/src/components/DividerHandle.js\":\"ce86c4482c640c8b\",\"/knowledge-medium/src/components/DraftEditor.js\":\"96c3d0feaa07b585\",\"/knowledge-medium/src/components/GutterPill.js\":\"86c68a78621f499c\",\"/knowledge-medium/src/components/Header.js\":\"16acab46c2470903\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"af807f731eeae860\",\"/knowledge-medium/src/components/Login.js\":\"372c2f7fadf6a24c\",\"/knowledge-medium/src/components/SourceReview.js\":\"f928814ae143bd00\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"3908d17592efca4c\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"38f2a2cdd56504e5\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"6403b9035a655da3\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"72c9dede89c04fd4\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"33e00e763f4c5194\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"05cab25138659735\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"05b48da50f3f37e2\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"80f29831e3e45558\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"e89ca13029fc71fe\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"4167adfdce40fccc\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"ab1fbcd35a984234\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"7a0afd4710598253\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"457ca53c832b51ec\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"0c3fe4a981b3f988\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"6ba55de3b586e26e\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"d2980b67901b4082\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"bd2a6a522c0741de\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"ae014da643ff92d1\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"40dd8ade557a6b91\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"5b2e5fc18ee361fe\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"11dba97aef2299c0\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"4f4e9c6bdb04c505\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"74481c93ef551fd1\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"c25a183e433b1051\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"d69dd96057a7bbf0\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"36ce7d3c5e06f5b9\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"758ca5715e72dbb0\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"79e6387b4837f7ce\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"9b1e2c7ad1ca02ea\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"cbd3ff7ce34fb9d5\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"23cf6a443298fccf\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"5e24445b0778169c\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"717f3c0de7f8a643\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"5a74715445b65c13\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"e93386ecba8aad2b\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"3fe8d45d86e46a3d\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"52daca7a88fbe33b\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"f1f570bfacfffe85\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"b938316d40eaad94\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"2efd9018d556dfbf\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"2048bbffd06e577b\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"a5467a3715388599\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d4f2a75f40bfecc1\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"efc0627d62e4cc66\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"5328decc92fc946a\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"dbb8301dade79afd\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"f5c2a23154bb7dce\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"ef42b38bf9bfb503\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"ef44b035038a8b06\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"a677f0a55ee24925\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4bd62faa53a967d8\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"eb80f72fb9baafb4\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"7b16bc716b60e2c8\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"e467184db476e5cd\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"3ad3ddde81ba7171\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"b8103e2981599e78\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"5c5ef2471ae60cd5\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"e5b02b6ccead6be8\",\"/knowledge-medium/src/components/ui/button.js\":\"936b42e657574080\",\"/knowledge-medium/src/components/ui/card.js\":\"38c1b4a6d52a55da\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"fdb96a9c3d56350f\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"4f11d6c9b798d6ae\",\"/knowledge-medium/src/components/ui/command.js\":\"9f6f02e0de5e457c\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"398ddff68e75cc13\",\"/knowledge-medium/src/components/ui/dialog.js\":\"7b20671b66f32419\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"be5558e708b8076e\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"58e764cce70024f0\",\"/knowledge-medium/src/components/ui/index.js\":\"142d46b2e307d70d\",\"/knowledge-medium/src/components/ui/input.js\":\"c264c11febd8b32a\",\"/knowledge-medium/src/components/ui/kbd.js\":\"81b8ff4bcc6a8738\",\"/knowledge-medium/src/components/ui/label.js\":\"cd38c97d8d06e659\",\"/knowledge-medium/src/components/ui/textarea.js\":\"342b5d822bdc10db\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"4367baf7d6ade5cf\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"ee5d5cc54a263db6\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"199daba832041c2c\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"8dc06682b222ee03\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"ee40bf3a8a07dcfa\",\"/knowledge-medium/src/components/util/error.js\":\"4bd54b58d2b9db51\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"627e6e3ca8dade63\",\"/knowledge-medium/src/components/util/suspense.js\":\"28450d3b4562a11c\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"2287cd0c021ae2bc\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"2e64d8df29aee845\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"e0b15287341f012f\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"19a370c3447597a5\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"f6b183371dea1bf0\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"2c9bf646cc7e8f7d\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"f5ebc4bb156d78e7\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"f3e69da20f09aad3\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"8bbe6ced666786b8\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"4de4a451d714debf\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"fd9a83b274624e7a\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"d97f263b45d1d424\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"c85b9330959f10c4\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"a1705502863bb004\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"b2c62c396b72f412\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"5bba4214f5f8f8b3\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"9c9131eeb9c1a232\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"46d2349c293822e7\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"5b92b71c26311b19\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"882f99001989b034\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"6b2a0acd27553813\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"01180bec4cf1485b\",\"/knowledge-medium/src/context/block.js\":\"e989e8aec812cfbd\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"25e8e1d5682b79de\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"a452997d6053839c\",\"/knowledge-medium/src/context/repo.js\":\"3603cb9eb9a19075\",\"/knowledge-medium/src/data/aliasClaim.js\":\"ba77e3b56fc2e363\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ea34bd5475f480f6\",\"/knowledge-medium/src/data/api/blockData.js\":\"cce32a84724cd7d4\",\"/knowledge-medium/src/data/api/blockType.js\":\"575202e576d48a60\",\"/knowledge-medium/src/data/api/changeScope.js\":\"eae04272beaf0360\",\"/knowledge-medium/src/data/api/codecs.js\":\"0f34acb1f04fe489\",\"/knowledge-medium/src/data/api/derivedData.js\":\"6718f70090e7b102\",\"/knowledge-medium/src/data/api/errors.js\":\"b8615d4c82235943\",\"/knowledge-medium/src/data/api/events.js\":\"c22cedf9d37a9376\",\"/knowledge-medium/src/data/api/handle.js\":\"8866d1005e290087\",\"/knowledge-medium/src/data/api/index.js\":\"a3fa71337b21a982\",\"/knowledge-medium/src/data/api/mutator.js\":\"4ee8dd37086108cb\",\"/knowledge-medium/src/data/api/processor.js\":\"30aa929d26abae40\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"eefbda82ddde680a\",\"/knowledge-medium/src/data/api/query.js\":\"73f2195c7a5df022\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"8b460923f2403e02\",\"/knowledge-medium/src/data/api/schema.js\":\"8866d1005e290087\",\"/knowledge-medium/src/data/api/tx.js\":\"8866d1005e290087\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"44217718ae066044\",\"/knowledge-medium/src/data/api/user.js\":\"ef793f1a4c4d964f\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"4e8ab4357fa4554b\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"e72d1a094406626e\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"96236ec97fbdd7dd\",\"/knowledge-medium/src/data/block.js\":\"2392eed46df56e13\",\"/knowledge-medium/src/data/blockCache.js\":\"8bf1c6832837991c\",\"/knowledge-medium/src/data/blockId.js\":\"fca70d8699d9797b\",\"/knowledge-medium/src/data/blockLiveness.js\":\"32ec25a8bd9426b3\",\"/knowledge-medium/src/data/blockMerge.js\":\"293700963a335549\",\"/knowledge-medium/src/data/blockSchema.js\":\"fef46fbbaa069b57\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"c7b1209798857e92\",\"/knowledge-medium/src/data/blockTypes.js\":\"aeaa2ee5a2078bb3\",\"/knowledge-medium/src/data/childrenView.js\":\"731b8aa63f4e3c22\",\"/knowledge-medium/src/data/clientContext.js\":\"15cd250aa81bcdff\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d076a49345bc398e\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"54c04a16e3c257b5\",\"/knowledge-medium/src/data/derivedIds.js\":\"2ace733006d949ec\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"6d4a5743de57eba7\",\"/knowledge-medium/src/data/facetBridge.js\":\"9f9ed627b961b5b5\",\"/knowledge-medium/src/data/facets.js\":\"eb940c256a24a7ba\",\"/knowledge-medium/src/data/globalState.js\":\"ed34fe69d9a29617\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"4ad2cbdb9c0fd636\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"15988e2f1f00813f\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"6bf23edc95e90e7c\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"d9b32c8abbace1fd\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"125b879cd9f0a2f4\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"60b02c5acad5e9a6\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"016a80ebb9a8b3b0\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"1cfe90957024123f\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"3bc6bb68b7a75238\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"2808d094202f793c\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"9b60d2c44d8d029f\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"4c31f0a657eee9ba\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"5c2498e3df933072\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"b1f7e5c4c69e046e\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"654459e478e38ebf\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"334843f7137256d7\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"32e9b89c90925c0e\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"a9e74225e20630f0\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"052c0af1b51169e1\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"5f012878ad228492\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"91cbf65d7499faae\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"845a19a9f4be8f5e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"4e231aacf7208acc\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"1efdaa27a370e9bb\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"7cb57ae1cfe0598b\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0d3695849befb1aa\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"17e5dc3b17c87256\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"3fe664b047be52db\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"4f55012869cb55ec\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"41f8d0cc490f7905\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"d741fa6a5c8106a5\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"45f25abb3fd4f3d8\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"de79216173adc6ae\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"f39b387409b398a6\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"64d137d0f158d8c0\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"7217ceff938ed82a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"83f9b051d1ef9743\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"5f336c054eaad96d\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"f36c3ee362715d98\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"80575f9c425e7efc\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"b84f786c8083dcf2\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"96dc2eed00e319a5\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"a4ff1ef5ba88c534\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"63b9d73b6d778aab\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"417e28112574f628\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"af82a04228a64705\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"4b1e98adecb9bda6\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"8778160c93424f70\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"c47ad0711655ae2c\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"6dfa545b280edbbb\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"34044284c477fea1\",\"/knowledge-medium/src/data/invalidation.js\":\"d4455bc104a1258f\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"ec5c798ee631e6b4\",\"/knowledge-medium/src/data/kernelPage.js\":\"acfcbcc9a898c579\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"6d30451586ddfd0a\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"ab71d46680c3266c\",\"/knowledge-medium/src/data/localDbStorage.js\":\"378498aa9980c327\",\"/knowledge-medium/src/data/localDbVfs.js\":\"c95e3b6ce5112731\",\"/knowledge-medium/src/data/localSchema.js\":\"3f5897bb903715f5\",\"/knowledge-medium/src/data/maintenance.js\":\"f4b7754936195510\",\"/knowledge-medium/src/data/mergeProperties.js\":\"43ef37de188560d0\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"0e8709c7d0a7d828\",\"/knowledge-medium/src/data/migrationsPage.js\":\"977ef0cb069703e1\",\"/knowledge-medium/src/data/mutators.js\":\"0c18cd7debc1d7ba\",\"/knowledge-medium/src/data/orderKey.js\":\"e977183feef1eec9\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"45854e8551f060ce\",\"/knowledge-medium/src/data/outlineSurface.js\":\"b7d50749e30f8fcc\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"70af654e34745a43\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"e9631ec0a8756778\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"a77b01585c4a5dd7\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"6986fe5f323805ad\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"677d41b1b7cb4e12\",\"/knowledge-medium/src/data/properties.js\":\"c26590238b706d02\",\"/knowledge-medium/src/data/propertiesPage.js\":\"e0689f197edc9a78\",\"/knowledge-medium/src/data/propertyChildren.js\":\"a3321c63ff0f2fce\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"064c696306b3b7f8\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"a6cb8b7d2a93747c\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"c4b5598d9ebe13cd\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"34163854582ddc9f\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"9a30156e44ff72f6\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"7dcfa4c176f7d1dd\",\"/knowledge-medium/src/data/propertySeeds.js\":\"1f267a3d5b00d25e\",\"/knowledge-medium/src/data/recentsPage.js\":\"4968716a13035332\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"808364883bbb9adb\",\"/knowledge-medium/src/data/referenceBlock.js\":\"44355fcfa330c575\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"8def1969686cec15\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"1d2526832e77477b\",\"/knowledge-medium/src/data/repo.js\":\"b2b7c66b7f47c511\",\"/knowledge-medium/src/data/repoProvider.js\":\"83186dcd476ba967\",\"/knowledge-medium/src/data/rowProperty.js\":\"c53c460b5ba23f0c\",\"/knowledge-medium/src/data/searchFilter.js\":\"7a17d467b0abde69\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"3088f0cc5b6229ee\",\"/knowledge-medium/src/data/stateBlocks.js\":\"da1c3e662d3923b1\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"e18f0852be147747\",\"/knowledge-medium/src/data/structuralInsert.js\":\"174d8fc4e9e33500\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"a65eaaf2038041c2\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"ee8f32170c532a51\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"1b82a3e05f032442\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"8f92ecf4931893ea\",\"/knowledge-medium/src/data/targets.js\":\"354989c75617e81a\",\"/knowledge-medium/src/data/typeColors.js\":\"751e49d043f5b8cf\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"5136e32ad97bfe48\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"758dc1607e5ac7d6\",\"/knowledge-medium/src/data/typeExtraction.js\":\"83fbfea4eaea92a5\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"4665fc0928f57ee1\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"160b1d55de23ff97\",\"/knowledge-medium/src/data/typeSeeds.js\":\"a9f81361cca64d49\",\"/knowledge-medium/src/data/typeTagger.js\":\"12bd8e2aeab7777e\",\"/knowledge-medium/src/data/typedRecords.js\":\"a6280f7b1de1bfbf\",\"/knowledge-medium/src/data/typesPage.js\":\"2a81b7c5597bcb76\",\"/knowledge-medium/src/data/userPrefs.js\":\"8b2c03d53be6dbe5\",\"/knowledge-medium/src/data/userSchemasService.js\":\"a04a34a0e6ff5ccd\",\"/knowledge-medium/src/data/userTypesService.js\":\"18f393862f1a1b4c\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"513835aa1bb610e4\",\"/knowledge-medium/src/data/visibleChildren.js\":\"7907607b3332799d\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"ccc6ce2cf43b341e\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"e317b7c3bf973d56\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"ae36ee28ee368086\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"d3a7bb105aa9cb7c\",\"/knowledge-medium/src/data/workspaces.js\":\"7267c850b7d1c4b2\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"6cdaf5675f02e90e\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"03d2bca325671422\",\"/knowledge-medium/src/editor/atTrigger.js\":\"1f22c60ab7313b6b\",\"/knowledge-medium/src/editor/autocomplete.js\":\"67fe492595e38490\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"192de8de667d01e5\",\"/knowledge-medium/src/editor/contentFlush.js\":\"ff94074632fade33\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"a095baf959a088a8\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"e176c9e032a3bc46\",\"/knowledge-medium/src/editor/insertImage.js\":\"9982e835dbdfeb9f\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"3e3310e5fadcef5f\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"7ad8bf57aae6360f\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"0d312f86c3ad3111\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"06d08e564f469479\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"56735b488d8bd86e\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"3356e192132f7838\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"8ec659223365e507\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"f0d7b74dc375f500\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"ccef44468a5cdb92\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"0ea30d46414f22a3\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"307f5ad1f36a7c81\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"473b8e1455f5103e\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"7237ef32fb1cc578\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"05eba6e5653ab3e5\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"fdfd7f6b8e8767eb\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"f0c1b2c213ff0caf\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"b182418ac7531a3f\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"49b7a70b19b53e5e\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"f0756b1da47198eb\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"fe9e5bea2319796d\",\"/knowledge-medium/src/extensions/core.js\":\"31a3f43b1ecac7a0\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"8086d5afe8f099c0\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"e4493696fb8b5018\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"c971495338ff7f09\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"33d69a966ec830d3\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"17aee34ff5aef3b5\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"f75e46b8d8dad4d0\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"7085d1d7a5bac457\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"5e9f0ef8bef15888\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"354cd9a66c62e15d\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a4f28b65bac468b1\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"76e1bfe98173feb8\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"a396b45af16b7641\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"a3536f64d354fd01\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"96c07bc8f368a10a\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"cbe38e97426a56cb\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"9460fc710834c74f\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"c3fb23f9f5475c3b\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"7fabbd41ff550f91\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"27af81f0f6bbb892\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"bb5917c3c70c3956\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"ec1a43c7366860d0\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"b47707b409a5d64d\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"7255d9e20c471d93\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"15275542422a4810\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"b333d70e6a989b5b\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"15ed7b53d1ad2b9f\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"a0ba4da4738654cc\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"bf433fa928900392\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"ecf0ac99552feb9c\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"de24fc1ea27a1043\",\"/knowledge-medium/src/facets/facet.js\":\"d806899fc53fd9d1\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"552ac37be4c49558\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"9f788ff01a9876fd\",\"/knowledge-medium/src/facets/togglable.js\":\"86c3802f7f1889c6\",\"/knowledge-medium/src/facets/variantFacet.js\":\"43a8c46c88c8c6b4\",\"/knowledge-medium/src/facets/verbFacet.js\":\"60a2d6d5f0115e96\",\"/knowledge-medium/src/hooks/block.js\":\"e9fcac70798716bb\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"18ee6a994b4aa988\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"6bae4d9d35e92e11\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"6f82f860ddde6437\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"f71f15c720308f64\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"3f2f3afba0566b0a\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"1341cd3c21c38281\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"0fcf1ee744f9fd44\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"e3a3dba6dbb0ed84\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"331d121b8a81ef97\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"bca2d32b3f781bc3\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"065faf0b719fff4b\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"d4ffeaf55ab238b5\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"30787d928dc1f70e\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"4c8a4b835f2abe27\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"b8c6d6a3a0b94bc2\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"343eab60c2cad6af\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"15337cb434afbf7f\",\"/knowledge-medium/src/lib/utils.js\":\"df74716492c2f342\",\"/knowledge-medium/src/main.js\":\"e927f9f3327622b6\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"c039bd792156cf27\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"fd0fa9c2558540bc\",\"/knowledge-medium/src/markdown/context.js\":\"738913583a980e8c\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"ec1f5f99db0ff4a1\",\"/knowledge-medium/src/markdown/extensions.js\":\"7af34043dbf9b31d\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"7a796871e94cc01d\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"15fb13c7c92d8918\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"02beef860af1446e\",\"/knowledge-medium/src/minimal-editor.js\":\"6e0b06a0dbfb9180\",\"/knowledge-medium/src/paste/armedCut.js\":\"ea98f9a8a6ba3aa6\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"69b6c1c908469140\",\"/knowledge-medium/src/paste/clipboard.js\":\"7bf4d3bb58dff400\",\"/knowledge-medium/src/paste/decision.js\":\"e4b935a1db75ed55\",\"/knowledge-medium/src/paste/operations.js\":\"30cb6d28ce9acf0c\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"9d0eae242215561d\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"d627d76ea5bcebe7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a3228394cb00dd2a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"242c4ce5ff5ac979\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"fd493185245ea395\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ba532f2d0d854a5f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"fdd859378d66ae43\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9a4c1648c0697101\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"dfe6b62407ac0cd2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"16fc42c3f87ca33d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"3829fd7ba083f6b7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"110ac69e48c12bdb\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8be0cd381315301b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"20a5dc5af94b6496\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"b1b1b6c95ba1b8b9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"5e90d91d13dc39d2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"9efdc64ded430219\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"f0397946726640db\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"c2aa238775e79299\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"e992763028d7bbe3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"9ecc806bada88663\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"72e894f7bfe0a36e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"1d137e2d522548dc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"3920df41ed98b5c2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"459acf90eecaaa4b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"b13521300db14fb9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"27b79d4c9b01ab94\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"3079b94b2cf17d67\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"749ac5b692710a20\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"2c3bd08af1b4179b\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"5b192ccb802261be\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"aa3be2e784ad5763\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"a35bdc9ddeef1016\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"ca9bed629faf4e3b\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"03323b7a2880f693\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"27f58a54df0ac34e\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"17572dc6389e1051\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"1f535c4530a9beda\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"cd2fa985ed97e5fd\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"91b59009a7a70f61\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"2d87452abaeb676a\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"59629c1a00bfcacc\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"bbba37f9d34f6b96\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"50af23ae44300f84\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"7d54eb0757ab7fc9\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"98f670319262b3fd\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"4011683c10b5995a\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"641a6ceb467b06d6\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"bab308fa5d035ecf\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"05cb7b3d38c79a11\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"e69fdf458fa97ab1\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"a1642accf92717a4\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"72502fd030250c16\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"ef2779a3aae269f8\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"8a66624f3b7f27eb\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"e5b2f143896a8bf8\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"90ee20d31044abc9\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"02ee5318ff2a73fb\",\"/knowledge-medium/src/plugins/alias/index.js\":\"a1d96dc852333e22\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"1cc4948592c4d451\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"c49ace522512aa4b\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"7e0c10f05a58e48d\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"bf1b8e5966f430a9\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"b0ecc1209bb201f0\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"5e00854818110536\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"521413068e7a65e7\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"ca1d7ae24cc4d1e7\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"d0a9acf3941b3ffd\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"addf8c2db322e185\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"244906ef52772d38\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"4af4c60e00e95871\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"a7d98eca30864add\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"60ad27174b482732\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"d0d90b247ff56b9c\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"40103841af3cd19e\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"a5966a50a8ff8199\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"21fd72e3a9e9a852\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"9adceb714a0a5cd6\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"8450f1d2e96e8c77\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"da2a338ec2741540\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"dde0ead9d40daa4e\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"c110e443f65a87fb\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"652af6aff3401c4a\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"62d02b62f1accc1d\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"9b046e3348cd67f6\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"302171d1d99b113b\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"5c9143e7758e3ae5\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"0949855d60802d40\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"11059205af2cd984\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"61f92aac24d6b196\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"91bc0540a4b033e9\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"e6abe68b19dffbb9\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"6e850a8f99c62ecb\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"95f8492ddda47b9b\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"3b35ed6d5e5cf926\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"8ab7627d40ea6705\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"68ae0cd4d84e77f1\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"8d298b31a2b4f275\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"7afbc2a616e3e7a1\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"6b6340c521d636c1\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"e6989f05461a6319\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"87698698204e02d7\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"6cd2a9111cf769d1\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"d4d904bebd65b9b9\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"9e90b670007b6bf8\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"63d4199ef2e1e3e9\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"c328946cc61642ea\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"777856da2a178598\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"269f0e4c90c23733\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"32eaa17035dd887e\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"69d2145eb3bea129\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"22485c6ed0d917d3\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f35d4a541b32214c\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"bff26c8d2401082a\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"fd4547e14b51bdf4\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"ee4dfb3679f062af\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"8717fd51d3f6884b\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"5e43fc304b2f304d\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"71ab5559c14230ab\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"6d734398aab68ac0\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"eeef141c5bf73d00\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"c882c3d3b5378978\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"a7b4c3e4946ff11d\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"51f0bda4fae96014\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"22e4bd991cbe2284\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"27a9bdd0a9edcb51\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"3f2dd0c1da470519\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"1f02c41e338797a4\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"884b5ab0f9ae8f1e\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"6aef8777b3997c6e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"72c2860ccf61c1fd\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"126dd4548a79d689\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"9dd324e86b8fe581\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"45aff2bb804e6f03\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"fdff23d9ce5b2a4e\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"612514e027b5aeba\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"f7bebffa57674d0e\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"f4e10b6da00131a2\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"359d1c7fce88effa\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"d64268f9ca61d763\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"efc8e1377cefa075\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"b72c72c80d207753\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"faa8ddf0dc6888df\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"1911a7f16a3777cc\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"14188847e36e5d7f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"f49c6f5f303371b8\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a45c180aa0f41b3e\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"ac93898020e7149d\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"963ee939de9533a4\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"231f15f4142352f6\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"4af61b2eb1cff879\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"ace74cdb4fc7b7e7\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"8fc905a9823a4462\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"e4b9471f88d01f8e\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"139abe0c08520bd3\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"30729e9944b17b75\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"7d455fbefb59cba5\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"d8f6959a82361faa\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"6c7aa6a42f5f1546\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"102162a52cb8a467\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"794f0180c50e7e6b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"9da4cb34dd859b6c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"81ccd29cb6bcaa76\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"d36bac5093bfcbc6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"e5beb5d7856e60ed\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"cf6e0bb0dc069bf5\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"05f69b3df7bac805\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"81d22b5cb2d8e8d0\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"1435fa8a05043af9\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"99d730641890a31b\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"907443bdbdc50435\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"46d2674b103febed\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"8a0fab4684e2e7fc\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"68c685c1cfe92103\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"06e1e41146567209\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"47a1a3fa43b6d40a\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"fac950e5e0afeb00\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"fd259aba9c550f70\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"e33510c8dd0fd14a\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"ad8b01116bad2f25\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"0d04c505d694ffee\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"5a7968f2b7eb6542\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"601d5a79e4f7ae5a\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"8af88b602c2c2db1\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"95517c2aeb732608\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"fe5c022ea7e5c73e\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"d77a89457647c845\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"e27734e837b56036\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"96cf5480acb07fdb\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"cf8c0abcafbd616f\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"eb182a0e9dfd9240\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"3ed8ab8c45cc75b3\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"b5edd69a11d1a7e1\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"b4a2b09b1e14b2ce\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"860f81919405ff7e\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"44b671f2060a0f17\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"4d57969d1b27e5f9\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"3b9ee14a82fbb161\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ffac6faf9605183d\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"0f29b0dd66fa3e12\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"dd4199f25ec5b300\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"7eaccc600c60ae7c\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"ca52768b1f9c4b50\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"6ba1e58a4ca8d095\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"92dc9150c902f9f6\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"501742c4c27d0046\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"afc3a74aa52ec397\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"e200426c45c6e97d\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"5d4e7f25b11fbfe8\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"2b59d4d2c40737b7\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"d706dd935f298182\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"d5fad5396c077eb4\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"6a74643a2c5db733\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"6e2116cdddbf7b66\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"a74647704d81d09b\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"2892e4ddef3c625f\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"9a7da8b1dd11db45\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"40fd285551a29305\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"542c1ba024c465f8\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"08e864c022f74c87\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"0d39627641680ecf\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"38c2b56fe902e5b2\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"ec2b093266e807fa\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"a8f3ec6aedecae8e\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"feb453480b2ebd43\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"fbe5818d6dda6f5a\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"9c631bbaf6068f20\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"4d864c17e04e8af2\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"1cbce4f6ac671427\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"91b315064e174f66\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"2936cea0f8158efb\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"f6df3b9187b5826a\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"e38c468cd78c6b81\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"d1b1729f2401032d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"48797fd38b107184\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"dfba205c2a6eea64\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"8f893149bdd6f841\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"99f65de397639d32\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"747f0ab0cad5416b\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"ab55e19d877f6e26\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"0204d3a86fd315e5\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"0d919a62fc92cd19\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"39c427644d9c9b2d\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"4706ba17554af929\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"9366468c91e8893c\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"e501b632ec96172f\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"68c6ff67075ec948\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"ebe0a908cbeaabba\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b5d9b25cdaf72e58\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"b259575efbfd4b48\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"cbee03d5e9e2accb\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"831f2647d964d111\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"693f2042e163bfb5\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"49da6b7c183e96ba\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"697a97382c254322\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"cb7eae26d3b0df4b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b44a5103b2bace92\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"2e1b9894ca69c8fb\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"0e39256089257971\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b4049a22f0051578\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"0adfbeab336c24ec\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"3215866a98dbcf4a\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"d373f95348037c29\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"a1502225e58faeca\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"cddbdc5c0cadbf28\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"4b25bc34b0a24451\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"5a4c42a03f12e416\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"7f4f33fc834c08d3\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"de3b7752f94c078f\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"f678a728913826b2\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"4cfbd242be06d087\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"386c848a6d1c9ee8\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"8d12f27a3459c299\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"3f6cb4b8c90ea274\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"805aa884aa6472a7\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"d1a6b14baa6eb3da\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"10e1ad6be2c70f99\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"2f430af0141e1eb1\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"222ee8190b742a73\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b7fa3d64b158f4cf\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"4c609eba77f75dad\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"165ca79be029d285\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"9cf6d7210a2dbf00\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"7afa70e6a0432aca\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"4d40269a7b711db7\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"398de145e263e56f\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"4e89939647fa43e3\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"2f4409957e8e7888\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"3a0727ba4643ebeb\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"73e225fb6c325e2a\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"e301447b3b6a4661\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"c6b72a3c8afceed7\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"518b0eb97f8148fe\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"d5c97bb7fa20b4c3\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"ddda91fe94f5901f\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"36f7f4034ec1f67b\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"a01fdf16af67082a\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"80a832b48e97b25d\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"1d95472e6a52c6f5\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"4a018a68f892a821\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"c36a47a2792f3b84\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"338f1372291ca54b\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"1a527c38fbebc871\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"756d9164fb699274\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"d941e071b765b61a\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"ef188c01729996fe\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"7df198b28b54dbbf\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"659452a99fce7793\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"6b6ddfecd0122c37\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"a40024d3eed85d42\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"0d7489808f525970\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"baea5581abc969c3\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"4da796194eea26fb\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"fa1624aadcde5974\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"6258b347d4d4a8aa\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"85c345fb1e9c2793\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"ceffca5380d1fb76\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"4ec117d080dd7b26\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"4df8dc9697133312\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"fe14dc691e48b3b2\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"888d6ef58a3334f8\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"ec7cda0ff0a0238e\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"d6738b7b0119db8b\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"a4837d7d3773d7ed\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"ec10971930126be9\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"193d8c556e558da5\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"c29c128978519416\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"d397a5e0fbf13b5b\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"825577222a59c1d9\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"bc19537ef691f436\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"83c9f24dcd3a67df\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"c029fe770b913ee7\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"5a70e6d287b8b056\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"f8380641fb60f32c\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"41f198ca6a31006c\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"5562700065d6b520\",\"/knowledge-medium/src/plugins/geo/index.js\":\"8393d8ffde2bfd5d\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"cc6bfcb3e89dceec\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"568ecc5995bf6fed\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"07f7df23f382ccd6\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"00282ccd211a3bda\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"64f7f5fad7069fb8\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"b62ddeb7d97fe751\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"87f08cd508c8b562\",\"/knowledge-medium/src/plugins/geo/query.js\":\"9013a1ab926e98d4\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"3fde816bd77df233\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"7a4cf10bd1c1e182\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"4c69e22bbf9e954b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"749069493fc6bab7\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"c585794c98d4ff61\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"e63f711b34238560\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"a18dc56398632b6d\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"5333c5f3f0be4fd5\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"9f0706e4303c66d3\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"33300c99aaeab68f\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"3296a7b1c8ed915b\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"55695b01bd19bcbb\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"65467903fd32fb1a\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"538cd73fe87d161b\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"26fa73fd4f5bd0f2\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"03dd1852d1c2be29\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"51d4798143ea65b4\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"2a429472c3a9f08d\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"9275afbda98c2819\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"167fdfe15a3903d3\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"b75ff415e302dc9a\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"4708f3ecd0efed80\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"af9c26e522de7b04\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"23ecbe60e0b83f24\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"84a71d4a668d6f5b\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"0b620f67a233c16b\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"c25f042d5116e2b7\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"9b1e1b97b1f92f3a\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"00427f499b0df15c\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"4384640a1cbd5ba2\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"4677fad389128c89\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"18609775e94afa92\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"c65c9ffea17b24db\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"080135c8f22ad281\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"0c4b1d50bc32a655\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"6bc15597c76553f7\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"a07ddb0b3171c261\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"41fa8a902d9a9a94\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"ce62ef701bc98c35\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"dff819865d515a56\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"fb9307eb19719862\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"850cf912687645bc\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"ac8abc6cafc97a6f\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"55113f7a18a4fcab\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"e6485e5a4139e783\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"5fda6bd217e7ecf6\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"a37edf824dd7e3db\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"fa12cb521682fae7\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"a6bb453ced43eb32\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"accf9c99a2f6e6bb\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"49d5b50290bbc281\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"4b175d3d5dbc7faa\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"23fb0f60ae4e7d23\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"1756e6cd7c03fba3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"4a390f3bcf6f1c31\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"36e8379b53e7cb4c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"792e17bcb4354cd9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"4c111914448934e8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"dde72b846eca9820\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"e088a47fd5d45dea\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"84a9a2c78765b2db\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"17e4b17da2440a23\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"ea39ba6cad8f2bfc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"402380bd642e3554\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"4512a5d2d8129608\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"14cb78925768e8bf\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"54de487b96c9d5d7\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"28ba58bc2d512b16\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"73a61a7cbe92072a\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"6ca0539c74f15a3e\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"71b779ecdb442fdc\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"4fc19d193653cb72\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"399dc7ad969940b9\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"78e0dea852b11ee4\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"2730b46826cbf1b9\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"9b1aa98b1c09cdad\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"a1d6c36b2a5c3286\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"4c331d1f724d15ab\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"427aa2a8e26c4f83\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"ee62990545db15d2\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"10ae2b15218a0136\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"eb3f788e44f81d4b\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"60c9250228e672be\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"59bafbb91ca9b929\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"c782e33a0e4be31e\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"3cfb2115aa3c1c9a\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"ac9109c44e6daa99\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"8c78fba8c330ca9b\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"579c35a88ad5e217\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"7b64441a45bf8fd5\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"47f281fc21fae329\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"8b64d00c0479d359\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"2476acbceb6a53a4\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"cbbe071f04a05ec4\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"88b60f2837c01a40\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"357c2115713e37ac\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"9430a86484587805\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"e40fead92971a5e4\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"133fa81084de5bf1\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"0df3655841758b86\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"286f8a95825bcd27\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"4608cf9822e25645\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"0b2f80a583f94b27\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"46524d7863a15675\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"458cb8bc0b5c7ad4\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"0c7dca97af6331ab\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"2694eda786b13e2c\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"09347a5a2c1e26ee\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"80454b7930f8d46d\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"fa83b790d47e2f3e\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"b132677d1f456a9a\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"8023f5d71732416f\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"5200618fb46bd43a\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"a592af79d777199f\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"97bcfe44960bca4b\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"079881758de93204\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"55e0c857cffc3b9c\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"20ade3b7695b1666\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"d5debb4c96d7dcf5\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"a1383000795d1ee6\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"a97ad368aee5e29b\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"fe0132d341a8bbfd\",\"/knowledge-medium/src/plugins/recents/index.js\":\"558501304a3ae653\",\"/knowledge-medium/src/plugins/recents/target.js\":\"731a8c20ee61d345\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"62893e51aa331844\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"2800e36c11d75b81\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"200b110574bc8946\",\"/knowledge-medium/src/plugins/references/index.js\":\"1eaf8c982aaa111f\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"fc2ab199aae265f5\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"447a0c3ca7592c9f\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"f1697ce862d5c68f\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"220f614a585fa6ac\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"0529045db5c5c70a\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"ed4aeda037411c24\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"639f4620d46824c1\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"0703df34d14526f1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b307b399e83b60fb\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"72d89d2bc138f0cd\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"d7487912fff60b8a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"49ec38d3e40390d7\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"df0d2e73df7d92f8\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"3d223cc067728b71\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"793282e0fa39860f\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"d6357f1d8cbdafca\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"82bf5ca8129cb183\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"3b8e6ef63ff3a430\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"ed36dcc61f9320ea\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"dde9f90efbabbb14\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"27ae98bc24f34c00\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"bf9943930ca20f29\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"cc3f06f165b39f4d\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"3cf3f27f400eae67\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"5254bc5eb7f8cc22\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"c475143a389a95e3\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"30940432ef9e64ea\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"5034e574107ed616\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"8df6b8f25c4dcd30\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"a2dd4ac0e7d03583\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"49029344814a3d76\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"51adfba399cb3775\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"68c6d435ac89fef3\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"0a70a1c7ece9d1b8\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"add0c5f4039888c7\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"0b8b6ffd590b4b81\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"e27ad3eb0d1e8b4f\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"71443754c1947159\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"00119be685682268\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"098af42a696bbd3c\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"06b3f87077f73c4b\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"cd008200293eb344\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"b82483ec7ad5289d\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"8b39def27c47e42e\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"e96d10dfdd811352\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"a510247b66c8aa45\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"c5add499956a5da9\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"e3a55ecf48447a36\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"773daad6a86fd317\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"0fea156de4226fcb\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"4defb717526aeb42\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c8d450607cc3427a\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"dc74df686c98053a\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"d6e435e9d7523a12\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"2fe82d3e85c529c2\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"5f3990cebee78b1e\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"7aea16221e1c0e0f\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"7a3cbb715d056863\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"2e2a5a9ed8e05f9a\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"ed05d2d400d3628b\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"fde213e8549c6e68\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"2b1eb5331995e516\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"728aee625a32de36\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"26df7a51af5735a3\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"ac78f49b58aff8c5\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"234583b6495ca67d\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"9b9da9381924a54f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"9cdce478845020dd\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"7fd74c890fa986dd\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"1c3fac5458d2bbf2\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a8cfa05e5fc234ce\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"9e8e5566c05f9c96\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"b70a6f8b220f26b6\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"7c8adf7f764d337d\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"fdcf64297799f8ba\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"a06cc33b14654634\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"2a6a8fe72259fe70\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"a6e92ff9128a50a9\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"328c912d431533c2\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"2131d9516ca70622\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"cceb380703456c44\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"08ba5137d2f8cd11\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"16b770c6b4825988\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"925c627119b73195\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"123e6a9cbcf3868a\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"4ad432cacc8f81d9\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"804ddaf645748781\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"b12062533cfdb4c4\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"7993177bc68e5bfe\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"3e30c456f58fd8bd\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"1d93e99109b66afa\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"79466af91378b52a\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"be71adc18cfac76c\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"fe391244e4a4c54f\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"b64e853996d17c38\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"fbdb5afd8eaf7dff\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"65254ce0f790e031\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"5f1fe37d4864f6b4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"c159c2d9a4bb849a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"1e0454273197b538\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"d492a52f89ce7745\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"d3472795ca282ccf\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"4ab268e70480cfd9\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"7446f1ef0a98b37b\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"08024fc01986152b\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"d598ff2a12daba00\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"8ce0c2f82fd1b7e2\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"a6fbc7d70a5e50d3\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"f7e05a0faeb11df5\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a867f30b6354fe50\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"6d3e906ba362b599\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"8f9da69b67d53c90\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"95f12d43c82d72c2\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"3849f495f3042eec\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"46102cf97a00ff3b\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"78b680eff91c1a0f\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"2953f0a12adc3e8c\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"4b1f37e0d966bc0d\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"3d4f3c8a3d2795b0\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"48bd9bfbf82619f2\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"26af4c70a719106c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"72382b24b0dd96d9\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"034cb7a592ea517f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"ea49e8a3988e8bec\",\"/knowledge-medium/src/plugins/tables/index.js\":\"64d7e666d1b4383f\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"19113dc4bb5670bc\",\"/knowledge-medium/src/plugins/tables/model.js\":\"4101cedff52fdd42\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"8a7c75a7971493ca\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"645b4eb34920244f\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"9fe7309d0dda496a\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"a6a5b081ce73c66c\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"210534464d9ad3f5\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"005d6e412d702e6b\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"694f9133edbb903a\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"c7fef52721b6b0f4\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"9085b4c935899ecb\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"0c92c9a262fd3d09\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"2e14e2a58b9bf2bf\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"9e535d5e59ce7633\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"7841eb636a95b0e9\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"b7b3bdebdfadf416\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"f4f7479dc905349d\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"98a6a49c4b154524\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"7084e1ac0454acfc\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"21e1beeb79cf0cd8\",\"/knowledge-medium/src/plugins/todo/index.js\":\"7159cd068822ba85\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"ea12e7d22094953a\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"b36926847c20c7f8\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"754c455039ef4805\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"784a7225fd9240b4\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"2a10a03c5aaae2bb\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"4d6c86a0b268d96d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"26110079818faecc\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"c5aa68f3813aaa73\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"f5b3ec438aecbe98\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"c75845446a5d0d34\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"c7cb7ebc5a2ae6e5\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"eb17d28b2c853cca\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"09946536b7c795f6\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"5210cd36cd958dee\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"fb22cb3cceb7a8a0\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"8d3a3a5455354c36\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"aef4bda411d06b0d\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"89583618f7515a16\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"d9c1018fef062c6b\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"20a31f598d7eb56a\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"88ace4700d57c511\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"7008757f7ff2c928\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"a0def0bf90889407\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"1f918f6751094f88\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"4a1beaeb0b978010\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"c42a28d6b20207af\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"adcf31da52114683\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"e1e87d884184b3f3\",\"/knowledge-medium/src/registerServiceWorker.js\":\"971f7512ce4b719f\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"2c95c10fd2596cf6\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"c05b7372be33a64e\",\"/knowledge-medium/src/services/authStorage.js\":\"03d0945b07ec60ba\",\"/knowledge-medium/src/services/powersync.js\":\"698d0f63063b6d93\",\"/knowledge-medium/src/services/supabase.js\":\"58aef7800d224e5b\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"ede7781463f1188c\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"47e1c45183968a41\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f506bc8426d81bdc\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"3e09b3692a5aabf3\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"e23d2adc27ff7f14\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"11d272297500079b\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"74cc9a9486474170\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"5c4156e2e8b7a27f\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"67ff32760bb064c4\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"f94c5eaa3296e550\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"beda1efff5d8d7e3\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"b745a2dcd67d2b4e\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"42ad07fc38c87d7f\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"cb00c78c92a1a699\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"543c79ab3b33cc49\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"d8fc1be81e971d2a\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"1de574c9aa71d395\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"0a1c5593b1f66d56\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"f4084bde9019949b\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"b942b9caa78a0aec\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"71d547dc2a1d4cee\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"4dc8ea1ead846ce6\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"a15b03f764c48473\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"824bf9eee1706697\",\"/knowledge-medium/src/shortcuts/types.js\":\"2d5647f35b718b98\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"fe06e12196d60037\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"c2473ae9f09829ac\",\"/knowledge-medium/src/shortcuts/utils.js\":\"fff3cf8b24bb7b78\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"73d11581414c1755\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"e094b6ed84ecef16\",\"/knowledge-medium/src/sync/byteTransform.js\":\"d6bef32d5fe41120\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"0b2691de5b2da76c\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"e475abaca55aa08e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"d07da86bc9a92599\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"80b2ac6bdd1cb329\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"3fdf62fb5f39ae44\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"54ca0e3beb0938a8\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"a92daad15304d772\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2caeaff889ca99cd\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"ff8cc29c499f4de2\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"bb81d885e19b1cd1\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"403d797fc80bdda5\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"2f13cb75e8179b89\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"626c2d7033cda548\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"4001ea65fc022144\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"d3872e2dc2edb3ab\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"7bd9ca87f7c53692\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"646e247859e96e73\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"cbc68e925fc87f70\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"3f91f662f9c027f7\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"16bbd2253c6fc205\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"ce704e1ba5debc41\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"a4ea5f6a3ba2b254\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"938587f6694188b4\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"8c7ab93bdd0ff6cc\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"64686142ae71ebc2\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"e8157f75b9e56435\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"a087643f0b7e6e64\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"be8926ffee35f430\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"9def573ed30f77f9\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"464ea792ce37c73b\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"d3e6cfffc16ea65b\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"14acc296e81cc0ce\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"dd318b968e1a2e00\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"1a0cfd6b646488fb\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"c1a7d392feefec27\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"2f7bdde1b8039a02\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6925030259bf8d26\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"a59fd66bb3dbe228\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"303748ad1fd2575f\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b6d1d45e0126aac7\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"24bd08e98c8e83c5\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"8ab0a824ad97f24a\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"510aff557ac542f6\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"d3e8fe4e814ee8f3\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"30a429319d9a17de\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"168956c01a68aa88\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"22bc5f8357026ede\",\"/knowledge-medium/src/sync/transform.js\":\"a76f8b6ee5a15b99\",\"/knowledge-medium/src/themeBootDefaults.js\":\"68d02d3306a68348\",\"/knowledge-medium/src/types.js\":\"a8fe82ce55157759\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"46d9726358f7f30a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"6b03077ca5a12e72\",\"/knowledge-medium/src/utils/array.js\":\"aa722d9c88814381\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"4bc8fed03b04ed72\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"5e068523601d2e92\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"619e1438b6caff12\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"e8ef49a4f310957b\",\"/knowledge-medium/src/utils/callbackSet.js\":\"efdc1625b21905ae\",\"/knowledge-medium/src/utils/clientId.js\":\"c6a39611fbb0dafa\",\"/knowledge-medium/src/utils/codemirror.js\":\"689395ea0c3ac490\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"401bb3ed2d31d8a7\",\"/knowledge-medium/src/utils/copy.js\":\"951c3806e865e32d\",\"/knowledge-medium/src/utils/crc32.js\":\"376e1587f2b7c7b1\",\"/knowledge-medium/src/utils/dailyPage.js\":\"defc18b221e0e6bf\",\"/knowledge-medium/src/utils/dbForensics.js\":\"8571a5b4063c6fae\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"2b2dcbd85a173077\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"6ea9d4a1c524c434\",\"/knowledge-medium/src/utils/dialogs.js\":\"d1470e605cc7c07f\",\"/knowledge-medium/src/utils/dom.js\":\"18b17e5984344dbe\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"acc10a51b37b1a8d\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"6b1bc7029ec43b4d\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"5fede78e8d8b0b06\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"8271befb34ab4df9\",\"/knowledge-medium/src/utils/flipSlide.js\":\"78f1a128c2e0fa0b\",\"/knowledge-medium/src/utils/fnv1a.js\":\"9a610524a88fb2a0\",\"/knowledge-medium/src/utils/formatBytes.js\":\"6843e3ab13bc88e0\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"01e3673c6d303b5b\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"9e84bf4c989b2a2a\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"fee40234ab65b4cf\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"a883bcef85be2ef5\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"9dd791232693899a\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"b4fde92b35fa7ca5\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"fa0ebc222c877585\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"329a6d354ae5bbd3\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"e66701fbe4eb3533\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"9b58c7baacca19f5\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"dc8c68c0bd25f829\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"94049b554686e80b\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"13d5463d6359f73b\",\"/knowledge-medium/src/utils/markdownParser.js\":\"4659815d8bfba037\",\"/knowledge-medium/src/utils/memoize.js\":\"66ce2380640f4612\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"708dc5d53a257294\",\"/knowledge-medium/src/utils/nameList.js\":\"11de5a08cfe716d1\",\"/knowledge-medium/src/utils/navigation.js\":\"94e06a451dec2a9e\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"147be3a80077af83\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"03b1f619a1228085\",\"/knowledge-medium/src/utils/panelClearance.js\":\"174937b59c568937\",\"/knowledge-medium/src/utils/panelHistory.js\":\"3ab6ca7335bdb3cd\",\"/knowledge-medium/src/utils/panelLanes.js\":\"592040ac0459566f\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"ac11679512a8f9bb\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"3c9a215bdd65060e\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"b95108444aed1dff\",\"/knowledge-medium/src/utils/platform.js\":\"ec43f8d9a74c88fd\",\"/knowledge-medium/src/utils/pluralize.js\":\"4c2d626aa4dc38f1\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"33559fea6d1f3587\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"6d416d0d5ebc528a\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"c670d8bf3f92f5f0\",\"/knowledge-medium/src/utils/react.js\":\"1b899f663855ae06\",\"/knowledge-medium/src/utils/relativeDate.js\":\"84e267924534eedc\",\"/knowledge-medium/src/utils/relativeTime.js\":\"82bb8b5f754a77f4\",\"/knowledge-medium/src/utils/renderScope.js\":\"25f14d00ed4f9f3b\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"60af90ab9eb6cc90\",\"/knowledge-medium/src/utils/routing.js\":\"a67addf4809f2eee\",\"/knowledge-medium/src/utils/safeMode.js\":\"0267c1ac5803dc97\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"edd66b02733d03de\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"28adc60b6c735fc8\",\"/knowledge-medium/src/utils/selection.js\":\"c9b6cb364480c52c\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"60c6514f989bb67d\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"2a6b320c08eab4e4\",\"/knowledge-medium/src/utils/state.js\":\"42870703970686b4\",\"/knowledge-medium/src/utils/string.js\":\"06deeb50997d919c\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"72676b64a4a52a6d\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"d3c1beaac46cf993\",\"/knowledge-medium/src/utils/toast.js\":\"dbaf829b5fe2524b\",\"/knowledge-medium/src/utils/toggleStore.js\":\"e105331abcbd2c5d\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"bb1bb278ccb33fa4\",\"/knowledge-medium/src/utils/userActivity.js\":\"00dee916debd05dd\",\"/knowledge-medium/src/utils/viewTransition.js\":\"98ccc7edd4a0b29a\",\"/knowledge-medium/src/utils/viewport.js\":\"e2ab59c083734567\",\"/knowledge-medium/src/utils/webLock.js\":\"96c0a8e43bcb5dd6\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"ea197ab51cd1c50b\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"26b991e54657f834\",\"/knowledge-medium/src/utils/zipArchive.js\":\"8bf09ddfb0c7c0b3\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"2369a27fbda53bcb\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"3a532e37e7229b9a\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"fea8c7daa25f68c3\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"41cc36eea8391e59\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"a86c0798cadd7fd2\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"87ee9a7744122157\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"e8a888a17bb4d3a8\",\"/knowledge-medium/src/vendor/react-dom.js\":\"2e1d0595b70c52da\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"840943ea04061609\",\"/knowledge-medium/src/vendor/react.js\":\"9e0d004f13a15072\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

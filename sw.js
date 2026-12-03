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
		buildId: "3d2c08708c6a-6179e1f9",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"28450cd2cd3278a7\",\"/knowledge-medium/index.html\":\"28450cd2cd3278a7\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-CUG_Fb0j.js\":\"9bfd189e9f19e585\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"72e4ba8fa49ea0e6\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BFOpjeTJ.js\":\"def7f4a42363d077\",\"/knowledge-medium/chunks/FacadeVFS-DMK4x4ls.js\":\"f22b8666792d89be\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-IIJbsC03.js\":\"8b44ba6dca5d7118\",\"/knowledge-medium/chunks/MemoryVFS-C0D79vKV.js\":\"6c3fd5cb9f5183e1\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CpPXcaL4.js\":\"6d7a9bf580d339a1\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CUQoU1fg.js\":\"88aadd5dffe408c4\",\"/knowledge-medium/chunks/Preview-raL7WyNK.js\":\"ea48ee851d4b170c\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-CcfIPnne.js\":\"33803098080efd25\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-BxTMgjN0.js\":\"8c13f22a13f39047\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BupOdQNs.js\":\"adc13ed622e67bce\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-0p1h3uxv.js\":\"baa7ba2d2d98937f\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BCuZKUxL.js\":\"6e9a8b47d60b81b7\",\"/knowledge-medium/chunks/react-BZ3rFpDw.js\":\"cc3843dece4e3b07\",\"/knowledge-medium/chunks/react-CBqsec2p.js\":\"bd1b17b5f44437ea\",\"/knowledge-medium/chunks/react-CRaqw8Eb.js\":\"94746d54516fdd3e\",\"/knowledge-medium/chunks/react-Caybb3EZ.js\":\"6b4e100b1610fa83\",\"/knowledge-medium/chunks/react-DWluFtrh.js\":\"5e5a224470f01045\",\"/knowledge-medium/chunks/react-_LHciNab.js\":\"30d49e8e7f6234a8\",\"/knowledge-medium/chunks/react-_r_2IFi-.js\":\"223dc0ae84ccfd12\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-KTkFGT6Z.js\":\"36b47e610573210c\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Ck-5EmVh.js\":\"c57154072b8039bf\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DSRqSanb.js\":\"501a918fd19ab7e5\",\"/knowledge-medium/chunks/server.browser-BlUkoo25.js\":\"e11413038817b275\",\"/knowledge-medium/chunks/textarea-DKsfN3Qb.js\":\"485f0f2dd0e8d393\",\"/knowledge-medium/chunks/ui--qP8Va1Q.js\":\"face82cbb06329ff\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"88e34cd0d6878f5f\",\"/knowledge-medium/src/appUpdate.js\":\"5e001910a2de7379\",\"/knowledge-medium/src/appVersion.js\":\"655b2585c838819f\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"3a3215e8ee7e50b9\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"974d3173c3d43bec\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"d96e1a477c40dcd4\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"1d9afdf9446fe9d4\",\"/knowledge-medium/src/components/BlockComponent.js\":\"ce9e9b6d43d63ea0\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"39e3cad003fd9362\",\"/knowledge-medium/src/components/BlockEditor.js\":\"16ba0b6ef130b96d\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"0dd772188434e21b\",\"/knowledge-medium/src/components/BlockProperties.js\":\"773dd1eca35f22f9\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"8729e60b969b7ab0\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"36e40a5243039ebd\",\"/knowledge-medium/src/components/DividerHandle.js\":\"622498f51652e6bc\",\"/knowledge-medium/src/components/DraftEditor.js\":\"9d34f979fd14a537\",\"/knowledge-medium/src/components/GutterPill.js\":\"86183e346af7cc19\",\"/knowledge-medium/src/components/Header.js\":\"a86cead75f7a9695\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"8b07fd3ff5294638\",\"/knowledge-medium/src/components/Login.js\":\"c3267952decdb8a8\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"98850fbc0930ab31\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"f4fd318a4b064965\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"a8f5c11cfa009034\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"85530a0c72889e8e\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"bf1c9efdc8532263\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"e1b1c939b55f0db4\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"2561f6d598261339\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"eb59d392ea0f11a5\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"3de117197e2e8fb7\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"847392ebd95f4045\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"97891d520ba78a9d\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"a550b8ab7f472a9b\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"19cc42e99430a419\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"884aed0b697c54b6\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"ee784b6091e2261e\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"0d0821e06882d969\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"c014169f35c46272\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"541090ff683d02e6\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"6f33fa8e710aeb0f\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"7d4581e3bfa95b86\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"6d38321eb8f1f762\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"75ff21ad8116f9d8\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"97b390b8a8a587cb\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"df831d70c635aa7f\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"f5e15cb52e30fc8b\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"062e7c253724382a\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"0c7c20b4a85e2eba\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"79f623d2bb1f04dd\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"930b2ea6e6a798cb\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"8fe6a56bd5dbcb3f\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"c3df66716cf3420a\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"cc8160e6e6f7bb5f\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"1fd6488e7b79fd94\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"f3e799bdf246b106\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"319d37b516897678\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"a203311776f5384a\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"9b087e574c0e8fbf\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"39cf8198bcaec14c\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"400909767ffad2b5\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"5af60c5bf0c5ad92\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"2c5c5a86c8f22180\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"07a39f4d0cd43e64\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"43a81fed8e1736b9\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"392d53bf57a9491a\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"ca4ae5a3b2be5e4b\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"511e10a20d11dfad\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"e836033cace4f2bd\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"8c03755dad61c9cd\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"9c3bb3fdf7337d20\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"438997eeec4b0633\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"44fad7333528957b\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"2b74d9e0e4088f65\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"ba8b0b62daf66ce7\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"76df6b1977cb5481\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b3db84f5a014be8d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"21186b0371cb9613\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"a3b3b5ec75878155\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"544ece314d8a17ac\",\"/knowledge-medium/src/components/ui/button.js\":\"56ede9303144c8ac\",\"/knowledge-medium/src/components/ui/card.js\":\"368995a047f4302b\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"f8a5fc5b00972d47\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"41e36fbf6dfcd1fa\",\"/knowledge-medium/src/components/ui/command.js\":\"5542381a8c446bd3\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"96ab359c16999d02\",\"/knowledge-medium/src/components/ui/dialog.js\":\"7e211ddfe8729cf1\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"23029f5eefd12d74\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"d8415c2196d9b84c\",\"/knowledge-medium/src/components/ui/index.js\":\"46edd58eb86480bd\",\"/knowledge-medium/src/components/ui/input.js\":\"ef99e495cb59e0aa\",\"/knowledge-medium/src/components/ui/kbd.js\":\"eb91f3b5f6da9619\",\"/knowledge-medium/src/components/ui/label.js\":\"f088c6bae8ceaeee\",\"/knowledge-medium/src/components/ui/textarea.js\":\"18a59762d6b8572c\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"470493ec92290db4\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"7fd06b85c6705b69\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"37223575db117778\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"89c92ddbc2897d8b\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"5ccbfd634fbee550\",\"/knowledge-medium/src/components/util/error.js\":\"76c50fd16a2817a8\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"512f1dd22a7784d5\",\"/knowledge-medium/src/components/util/suspense.js\":\"4cfef1ec34a33265\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"4c1122ef1c8f8f9b\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"c8f90885d0f26f5a\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"6f045311732a0cea\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"c976729a6bb5e5e3\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"f4416e936f3389aa\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"bfbcb7fad48f4fa6\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"4fe29099ae1e6314\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"fa6f77cd802f72e2\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"f3bd7cb892221dc7\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"465e6b6ff2ad8311\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"a564c898980fd489\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"ba9f971f06e07bd7\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"899ea1ebae6d7dd6\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"f2f4c69fdc5ca19b\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"168c1a729b0ca0e7\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"38b67b98a887b6d8\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"428957315e3d1611\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"f311a3e1aba77747\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"40007374d275115d\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"9c9423638a4dfe55\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"cc97132e7d8a85bd\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"6df28e759d8b45f6\",\"/knowledge-medium/src/context/block.js\":\"aa1de76faac4a546\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"b970a96e0d742a91\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"58fca563119b501d\",\"/knowledge-medium/src/context/repo.js\":\"ed3767b2354e3961\",\"/knowledge-medium/src/data/aliasClaim.js\":\"64e1a8c0eb7e3916\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"eb2748617fa22b40\",\"/knowledge-medium/src/data/api/blockData.js\":\"0703de2c406a0531\",\"/knowledge-medium/src/data/api/blockType.js\":\"0f8007d03974fb0e\",\"/knowledge-medium/src/data/api/changeScope.js\":\"332c8aa6a81163c4\",\"/knowledge-medium/src/data/api/codecs.js\":\"599a34a9063afc24\",\"/knowledge-medium/src/data/api/derivedData.js\":\"7bf0a3f673ec1e05\",\"/knowledge-medium/src/data/api/errors.js\":\"d9ffa90e3c3eb919\",\"/knowledge-medium/src/data/api/events.js\":\"31519fdf784d4851\",\"/knowledge-medium/src/data/api/handle.js\":\"4095e0e589a862e0\",\"/knowledge-medium/src/data/api/index.js\":\"9aea745dc0b0fa26\",\"/knowledge-medium/src/data/api/mutator.js\":\"bf125ebe676a6670\",\"/knowledge-medium/src/data/api/processor.js\":\"b68ac08259595270\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"d31e42f5e3daa27d\",\"/knowledge-medium/src/data/api/query.js\":\"da1f3ac78d79fee2\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"39e0264961a4e2ff\",\"/knowledge-medium/src/data/api/schema.js\":\"4095e0e589a862e0\",\"/knowledge-medium/src/data/api/tx.js\":\"4095e0e589a862e0\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"54d5506bf573939f\",\"/knowledge-medium/src/data/api/user.js\":\"86dd423ada2a243d\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"352c27ff081fe154\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"3bbf32800fe5a8a1\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"e7a70e58d1fa3f79\",\"/knowledge-medium/src/data/block.js\":\"310ac1d0c68e9f4f\",\"/knowledge-medium/src/data/blockCache.js\":\"962d3304b88ece92\",\"/knowledge-medium/src/data/blockId.js\":\"20e4e0fc422d4c1f\",\"/knowledge-medium/src/data/blockLiveness.js\":\"537d5382a419461a\",\"/knowledge-medium/src/data/blockMerge.js\":\"51770bc27b8583ac\",\"/knowledge-medium/src/data/blockSchema.js\":\"f26b407e60001552\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"8c869a4dc1baad06\",\"/knowledge-medium/src/data/blockTypes.js\":\"53bf7d65a4096ced\",\"/knowledge-medium/src/data/childrenView.js\":\"5fafdc18fb880f0a\",\"/knowledge-medium/src/data/clientContext.js\":\"90994c4eab8fb676\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"05e20088668965ff\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"f7e0a2f687775dba\",\"/knowledge-medium/src/data/derivedIds.js\":\"e32329d2ce4de9ae\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"cc81961891a2645f\",\"/knowledge-medium/src/data/facetBridge.js\":\"d3f04957992cd06f\",\"/knowledge-medium/src/data/facets.js\":\"e619981636040b99\",\"/knowledge-medium/src/data/globalState.js\":\"0bd9ff67bcbca9a6\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"7b5bc6bfb61a07cd\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"a0687875ef071ba6\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"ad03b84c24489417\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"a63dbf6bd99d86d0\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"9a40176ab7aa8d5d\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"bfd177a3c3fb5ea5\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"aff96c00bed806a9\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"eba7f39ed1d31fd5\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"0a32f449cf119ae4\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"38837859122bfb05\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"36335938ff1c683a\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"b8c32d7e04685d8e\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"9926c8533467f75b\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"526d16b768572cb5\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"c3111a3e16e4f0fd\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"f1324304131e824e\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"58222a29c4661fc3\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"d21cd2874677663a\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"f98aa136f7fc123d\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"d8de0335282017f1\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"61c9f2fded7409b0\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"f342a90490d8c22e\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"46217b5370c50698\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"64571a52aa1c8d3b\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"b661e2457308e32a\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"e93252a0cfd518ce\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"c2d39912201fb39b\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"3e3e11a3bafa6d66\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"9d3851cb8043b578\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"30f42808a4404a83\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"a11bb3f03480a66c\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"747f1a7afc3aced1\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"1c62b9e16b89e2fc\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"14f0570f67ff4e8b\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"8c022e1741f23725\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"36ee70a0edc5d84a\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"06c6381b5619bc58\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"89a99a0530ad0a82\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"24c8cb19d333cd77\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"701c1c63c3c7322e\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"7b9e297c4f078535\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"319a2843ec28037d\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"52f69f0cecfe4df6\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"5bcc266495a52c8d\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"133befdd25809441\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"c5a1dc23b5366994\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"b36eb2a400ee8816\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"5f25d48b08be2915\",\"/knowledge-medium/src/data/invalidation.js\":\"040e46d2027d0f5a\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"9ecdce7424d9d53b\",\"/knowledge-medium/src/data/kernelPage.js\":\"7bd37fe1a277f0bd\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"cf7423f2217393bd\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"a9b487adc08c369c\",\"/knowledge-medium/src/data/localDbStorage.js\":\"c7201bd1e0df3137\",\"/knowledge-medium/src/data/localDbVfs.js\":\"3723bf9be4ea501e\",\"/knowledge-medium/src/data/localSchema.js\":\"13a20788734e52ef\",\"/knowledge-medium/src/data/maintenance.js\":\"cbc61ac7e8acc698\",\"/knowledge-medium/src/data/mergeProperties.js\":\"15355f39c644463a\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"6544c41ea1ced7b4\",\"/knowledge-medium/src/data/migrationsPage.js\":\"3207baffe69fa666\",\"/knowledge-medium/src/data/mutators.js\":\"bf0cb989ff6d5d58\",\"/knowledge-medium/src/data/orderKey.js\":\"87559470ce772657\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"a58f620d9ec5471e\",\"/knowledge-medium/src/data/outlineSurface.js\":\"fdb52ebea73ebe59\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"6c61776666c20be3\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"2340ac2a556cdf87\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"11462f554cbb73ed\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"b14a7779bd8f1a4d\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"92a99597b6f519a1\",\"/knowledge-medium/src/data/properties.js\":\"3deb21e9968d594e\",\"/knowledge-medium/src/data/propertiesPage.js\":\"dadf4f0e3d46f7aa\",\"/knowledge-medium/src/data/propertyChildren.js\":\"761f0a97c1dc2555\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"8bbe37225f70f793\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"7e6a357514660dd4\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"7513c2d54fada83c\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"1d3478022fe5a790\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"b318a874a9b646d4\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"2c245ba050e234e9\",\"/knowledge-medium/src/data/propertySeeds.js\":\"e0578743ffacafbb\",\"/knowledge-medium/src/data/recentsPage.js\":\"18bbf04a7944a0f7\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"9b9750a2456d96e6\",\"/knowledge-medium/src/data/referenceBlock.js\":\"d1e242305ab50d0b\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"1cc7b4550546b07a\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"d3df1e30c03c89f2\",\"/knowledge-medium/src/data/repo.js\":\"c3a274985f6b4cf1\",\"/knowledge-medium/src/data/repoProvider.js\":\"31b2b6e64d5de75a\",\"/knowledge-medium/src/data/rowProperty.js\":\"7e672129765e5331\",\"/knowledge-medium/src/data/searchFilter.js\":\"1055efdf7c261bd6\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"79839d0b77c5fd24\",\"/knowledge-medium/src/data/stateBlocks.js\":\"ebde5b0b69422dfe\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"24de505c6ce549a4\",\"/knowledge-medium/src/data/structuralInsert.js\":\"32c27b23c8ae79aa\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"bfb81e5c49087a21\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"3e562d39d0dcebf8\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"500a7d5651c4d9db\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"2660d93945a6eef2\",\"/knowledge-medium/src/data/targets.js\":\"b948a693e64d8d80\",\"/knowledge-medium/src/data/typeColors.js\":\"6bef71a1810e2e01\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"55f47a4ead1affae\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"dcd884e98f20c5a0\",\"/knowledge-medium/src/data/typeExtraction.js\":\"17fb5bafd9f73667\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"37a2fd375267a7c4\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"0fc4b6ed4709fb4e\",\"/knowledge-medium/src/data/typeSeeds.js\":\"55156ae474cf0fa2\",\"/knowledge-medium/src/data/typeTagger.js\":\"0b2ac92e30835ad8\",\"/knowledge-medium/src/data/typedRecords.js\":\"425dae3f850362b1\",\"/knowledge-medium/src/data/typesPage.js\":\"f6b4d9db1fb94a2f\",\"/knowledge-medium/src/data/userPrefs.js\":\"1e95812c0a3d015f\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f1a3f86b59409126\",\"/knowledge-medium/src/data/userTypesService.js\":\"8aba81833bc3739d\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"4ab0400b3d8d0c4f\",\"/knowledge-medium/src/data/visibleChildren.js\":\"dde987ca20a44002\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"7e2624132a53b116\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"c0ade1ac6092f1af\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"f27ff11e729ff6e4\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"0ddf469273dce79f\",\"/knowledge-medium/src/data/workspaces.js\":\"6f9631bdf3162f8f\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"e6be5086e35f23fe\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"c931e625bb9e4914\",\"/knowledge-medium/src/editor/atTrigger.js\":\"d1a2ead168c622b5\",\"/knowledge-medium/src/editor/autocomplete.js\":\"08c0137c5dab5e7a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"c66b1c04534a0796\",\"/knowledge-medium/src/editor/contentFlush.js\":\"2b690689e0ee07a2\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"2f02d29e3c7c2595\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"aac8d5850186b31c\",\"/knowledge-medium/src/editor/insertImage.js\":\"09559f9eca4eba4a\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"26bdb1446fae33ad\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"08ac2e4cda00b628\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"8c888bcfc9d0f60a\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"a71a0cb274528d17\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"4832bf203d4264f6\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"fcd7ca5722639400\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"4347d748f346e1a8\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"99304c95b972d8c7\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"9efa7f40c9f08c4f\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"925862fae35858ac\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"e4c6a1655c09aadb\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"c9bad0168057a048\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"dce4d4d00fab50cb\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"f61f331af55188b1\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"bd0ca1e7edaf7fd0\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"fa3e5fee1feb5413\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"c2e2e9fb060d7061\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"424e5a0b528590b9\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"7bd4c1d6dd1e0fc2\",\"/knowledge-medium/src/extensions/core.js\":\"1585b7bd2bc42b38\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"6506fe83a8fbabc8\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"da6ebc8b46ac938f\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"d8bad481a7c1e14c\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"158ac1aef4db53c3\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"c2a016316d98f12f\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"5a0840311098a587\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"3d17d8d2395389e2\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"649ae43a7372ab87\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"f16d26184bcc8795\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"ecf13af779b3ac9b\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"6364d14095d6c1df\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"4b682683539f26f2\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"a05b256a1a78c4e9\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"4fa34140225631be\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"7806a9aa1c2079c1\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"1b3efa1b9dbfa828\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"434a1bd4db36ca5d\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"d89bbef34ceaa0c2\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"d032daf8ca09d5b9\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"47c060e8e5f1dc44\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"9af8f24295749277\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"4fec827bf332a598\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"6d8b2b7faa0d0b07\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"f82c6656a35ee19b\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"d940be978cdbb686\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"56b7b63230c18d56\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"36d998e5d131156b\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"f379547aa2014825\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"fcbcbf4a94322ceb\",\"/knowledge-medium/src/facets/facet.js\":\"3f6b29948a742333\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"d15f0a679ee22c15\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"09b853b9048d8293\",\"/knowledge-medium/src/facets/togglable.js\":\"6b42a0dd5466c169\",\"/knowledge-medium/src/facets/variantFacet.js\":\"7bcdc6e20d01ac0e\",\"/knowledge-medium/src/facets/verbFacet.js\":\"9cc87fa7cf8a4e74\",\"/knowledge-medium/src/hooks/block.js\":\"d5fa5c03b33076de\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"ceaf4659a5a08d24\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"e376a6c540be799f\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"c8e5314c835b8c4e\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"1ac16ea1e7cc74bc\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"f9006942528b9668\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"2fe909e4b298c4dd\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"ca4d1a9ed3b75c0c\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"95afc7f6ba07b390\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"2941e4399f4f1203\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"97f2b863bc2e8f2a\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"0b7b1a20966bfbb7\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"0de1c7f267f29fe3\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"b27b6feaa9c7bb56\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"e1af50c4b2e2fee0\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"6173e41c183dbb8e\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"c43b210d6173ff38\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"eee1c0059ef32044\",\"/knowledge-medium/src/lib/utils.js\":\"0c056882caea6cda\",\"/knowledge-medium/src/main.js\":\"2e52e678b6fe47cc\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"b69c2e81b1360910\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"aabc9a5b977ba0ee\",\"/knowledge-medium/src/markdown/context.js\":\"139d4e7e0fcc3046\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"e00d2641741be6f1\",\"/knowledge-medium/src/markdown/extensions.js\":\"5982e6f708969eef\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"77fa6dffdb263284\",\"/knowledge-medium/src/minimal-editor.js\":\"aa7b86d28f725cb2\",\"/knowledge-medium/src/paste/armedCut.js\":\"ea3a80aee4d3feac\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"c6eb804604891a18\",\"/knowledge-medium/src/paste/clipboard.js\":\"15879255e26208c4\",\"/knowledge-medium/src/paste/decision.js\":\"cf42917837ecd3ba\",\"/knowledge-medium/src/paste/operations.js\":\"d15fafbed596bd67\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"e3978c7bbf6c3e79\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"d29ba867ec1d0f1e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"fb507d7b1a7dbbc6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"33270eb1ba8f61c6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"0f450176bf73370e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"24d4ceabb740184a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"c370104e93e82ef2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"c4ee89987990434e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"3ee051a10e643954\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"a8e6336b966880c9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"75597b9f101a182f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"ce17a09d4efd1367\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"7cd8c4d327319f50\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"8dcb52edc54d26ca\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"b63d2535c4f587b2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9a76832ae3204b21\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"7dbcae3656deff5a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"e914bf56fbd00401\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"705edf5a439f75a6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"ef917647f4a7a53a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"72648f85d8cd82b7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"54df1d7026e95b2c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"a7ebe6a8fb89a977\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"b4d310bdf2942947\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"0737705c96399cf8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"073d08272a47e167\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"b2b8915206e40eb6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"aa9023e2cd36590e\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"8d338ed451ed94cc\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"dcff7698f8cfd825\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"032bffbbdb44b558\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"53cf33ca582db6ac\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"d00024d2bbfeb877\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"761f99d49f0f7883\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"c773c14a45c01301\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"492b268dfbf26db4\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"ecbd83b40d86d1b0\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"f537fd04a761788b\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"8694c5a2aa2efbf2\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"a7a1e56797d6b3a8\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"0311301abdfd3196\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"cb29c26d25182dc8\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"7afbb07622cfe766\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"926d979b5cdb964a\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"8d2fa32c92be5129\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"02123d6e3672bf94\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"dd63b4c92e8d2d58\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"c55c4d4ee23e1d55\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"555b8d57fff8bef4\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"154f2b4ef4fc4e22\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"b33353e707a5b6a3\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"4895ab7f87a53cd1\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"7a8e48204dd356b7\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"dc1b3c7dc2699ff9\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"b76d4b51eafd11f4\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"08612ce5dadafa15\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"561b2c5d36cd15ee\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"df1f77bfddec4cf2\",\"/knowledge-medium/src/plugins/alias/index.js\":\"860805bc12b095b2\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"ee9a56654c9a8449\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"2081cbdbb24c12a6\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"490e16bdac838c2c\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"fa332b33cff73bc3\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"a50288466b51f632\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"757c54d3f9f112f6\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"bc54f69170870c7c\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"565c9ff8b30a0193\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"b35ac7ff0873f212\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"e49d32d0716b109b\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"0e8a3474253658f3\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"19c71c9c4a18c404\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"77a63c51f1a973f3\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"9dae7f92779f2900\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"f5330298c8911291\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"007b8e2a5add4893\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"15e5be727fc34494\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"02b0b2bd14b7e254\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"8faed962d3e0ff07\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"efe2fa81618b924e\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"fe01abb6eaa07408\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"bd007cd2b3ef7001\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"861e1d4df8e9b233\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"9460621ef07ab1bd\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"ab7ec94b8785b405\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"407027eeb53cbfc1\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"fb03982bdd1053b1\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"60aae9211af61eb3\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"fc573de6e2071d00\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"b48a0070fce0d067\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"115d03725f2b1d38\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"b3a1f3860763b280\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"c65988b546fc7ce2\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"63e3273dac48ae7e\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"eceace9603bf52c0\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"ee5947b211e91fa4\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"c052cce961ef6559\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"d95388e1e5510da7\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"d9e63d5ba2bfbe02\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"5b577d16e6448e73\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"d8b6f61eaf4912fa\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"a0bf60b05422676b\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"e9148aedb4598a39\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"17b22e04e69bea19\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"00f5d01f184f8714\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"d4bc983b877c0a73\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"8684cc0181003f58\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"e436721f4a8dcc17\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"4820e11b54317b07\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"d076a17baba31736\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"5ab650f1cbe57a13\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"3dbc072bfbac9f65\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"2aec5b821ac7522b\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"96ced0a34dd02776\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"30b113d864b064ec\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"9d38429ffcb5302a\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"7c64308a0d957d43\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"fa0a4d08ec3d6421\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"1b177bea2bced31a\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"52d52dbd5b1bd85d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"9d2a6c7c15770f24\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"9f43546f960c7989\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"e2d6623734c52c81\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"bf024f91afcd3d82\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"28fdc47ffaced766\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"3cc3f26001bd7d6b\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"5b54b8b9fb985e09\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"551dbfc8d9ecbe59\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"a34e11d3f50b9b03\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"130c7152d8eb5fc6\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"a589578bbc1450fa\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"f5d0033207671dad\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"5b3d48fa5aab3997\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"6d86d9ee81d6c6d5\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"a86881b6f98722b9\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"989a8021e0332376\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"915b0a817c46056f\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"46061f64679be370\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"8e7f982ae53678c9\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"544eaccf19efabec\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"009aa7a7129c0fb6\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"38f4f5e87b9fb509\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"c036fe4b1c740a25\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"567af079e2047576\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"347b4f1f87e62641\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"cb11973189ce1661\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"dcf82078dcfd5017\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"2a90f1a91d662188\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"8f0687c07ed3744b\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"aa899ee1782994c1\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"9740bd1691f83fa2\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"2169c951462a25d0\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"56092d57e44ed53e\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"6d1b764f1f91ad5f\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"a183d0cc07cd2b5a\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"2a7da7931efb88d8\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"2cb16dd93e237718\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"15bff56daeda87e7\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"9a3272fc622c8d4d\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"c0f15366580f2552\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"593002bc15f48fd3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"7bea28bef6ffbb47\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"39829854a877fad3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"1a3a65a6fa92cbd0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"535dc7374be5e1ca\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"04e0e2a0a9ac34bb\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"d3f17efd0619d591\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"0c53fbcdaed56979\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"4a6fd5639d93e507\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"2cbf1f81611be180\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"068d432b6a1f04ec\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"b78181ef1d92b71d\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"c7bcb2ce6cb692e5\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"dff0dba15d901034\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"7e287f15fcd3fdc5\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"6edcb0306fb91031\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"849c6251e2d6b183\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"7085933264638e8b\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"a9b29db841bd0fa3\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"32c2da6cbfd8686d\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"55a11e6a426e99ac\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"23d91d2c10a0fa6c\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"79ee2c971d7b7df3\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"d11dd065ffaa05ab\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"e68602754d5e2c4b\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"e1f4c05c0a0204ae\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"ecf0cbaa47202067\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"179306340d60cbbf\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"6f787292c8a5aedb\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c8e67cef837a7d37\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"381e73c26bd105e8\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"3fcaee7cadfa0551\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"c97e9858226bcdd4\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"88f7e5e0eedd4f05\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"2828c4ecb65e9e1e\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"672e68cb89974487\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"99484350ebf48dd9\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"16dbd2519832bf10\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"eb8b02d93468c822\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b0ebc01ae6259811\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"b48a15c30c732e7d\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"c038044a878be447\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"14f140b28af7e8ea\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"cdd2536638491e7f\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"8a568f7d6a57776a\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"6749761c6ccbf3b7\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"c4fd8b8420a1a396\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"c1613df894601184\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"db20b7dce5ab7c30\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"8fc28a931b1cafda\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"0fb18a95c4d63c81\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"bf423b6d72917efd\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"f9b249881493fe00\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"c0ebec594a5d353e\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"804bf06abc0f8588\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a64f7712638d5889\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"de145d9e74940976\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"d28ac68f62b2a07b\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"153fddc45369ed97\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"957b7cc628cec1a6\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"92bf30be8cb6222b\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"5c1a15ddd9368329\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"3419a331c3999603\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"fc0229a140b5c8ab\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"95e33b3c9808ebad\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"7f34d175981a4d7f\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"04a7539b1d61ad39\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"1d13416d81737ebc\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"9bb2cc1468973c94\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"3b2b2dd5402646d4\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"e5afe10001e18583\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"721b755522fbae60\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"b99ad9e7cf25e239\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"7ad7d12c927a5aa9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"42b2f2786b1f6acb\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"5ffd10c85a877771\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"8aa91c34c5e545e7\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"8ac3192f303d86e9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"2f996fb97b74b1cb\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"2a3995b4dbcf2f8c\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"bc9bcaf77aa445c4\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"713d8e5e47969f42\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"0c4ff8ae60bf9a3f\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"203a2eeb6a0aded7\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"f2da7bd8c0abf897\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"6d2a0d552a612633\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"26711c07b6c73cf4\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"d4e0962086da5129\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"036081463898164f\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"056964a8de4cf464\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"1a5b79663d78d23b\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"1af78b84d50208dc\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"07fee9419c07dc35\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"b97f77db1d985ed0\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"6355dde4a4b67bb5\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"7d92ac70d8866837\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"737238925960fa7b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a6dfa1f7dc81c61b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"1a44a5d333adf85c\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b3d44faf86222e02\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"c774fbe33460067c\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"3a1ae8a227b11bbc\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"885efcc77763943d\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"00a9c0126dee455a\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"fedcdc33f9774ac8\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"fe7f2af02b0adcb5\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"51b5046c48a584b6\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"b0e160250f46df36\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"d7318ea1dd7535bc\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"4cfc0f3b84a661bc\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"36e906051684c778\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"e69d96c8e2385572\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"2c60f1d197dd3ebb\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"91c0e2fe08bd5e14\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"6242f1fb20b7257d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"7eee547c376cb8f8\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"2a322dd10b6e713e\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"2ebbd14857d96d51\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"5311f82d2c1fafe7\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"cca9972846ed0868\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"178d711c7156056e\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5d2ba9f7a67d3db0\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"b3efc1ce13a28330\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"df7f649da94028f6\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"2c14fa1a88df6420\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"661a7d74871d2bb6\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"5f5c5c57ea9a3fe3\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"71d6cf2a896977dc\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"c4944f8b535d2568\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"995af1edf7e112d1\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"02b79dbf3c0b07ad\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"399ca1050dce47cb\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"feb2fed32a1d4330\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"e75d83040beb01e4\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"a5dc725fb98f747e\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"74d7e635307ccecc\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"aa02a4bd368976b2\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"25d7d62e078cce6d\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"fdf19b601d828c67\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"506d666214254be6\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"f9a360b9389684de\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"73835f6bd5399c29\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"06566ce0b1082bc3\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"5ab56394940bc025\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"21cdddcae01bc141\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"97985fceb07ad861\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"194669e5168545c5\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"c5a1e54370fd5bf1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"b41ef94bb156dbcb\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"f250304d50938946\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"a7ef5ec33ecfd433\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"26a6bd088a111dcd\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"8f4dce76c5419333\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"c597eced7954e102\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"b670f784ad382d65\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"236ff9ce48bb63d6\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"d8b5a45cd88be467\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"09c97f1ee2b74db3\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"29b2595cb058f735\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"83c78efa969e8e1d\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"32b62ac94418506a\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"fadc28481aa3e7ad\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"ebf9e8098b8e88d5\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"1429f1544abaa5f3\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"58e42cbbc64dbd78\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"c027c293676b8455\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"c3719925c6d57710\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"f704fc34bacc4bb7\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"315a8e84de153ffe\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"8e0dd228fc98ad10\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"9799a79f2a8fdaa7\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"50716b20bdba6d34\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"ac30129ef267b3c3\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"0a822b56e0a96af9\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"29596d379ca0411c\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"0ae2f239b28af65a\",\"/knowledge-medium/src/plugins/geo/index.js\":\"6ab46640082225b5\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"64f66db215567837\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"f42c4f77841e3602\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"246c7b9b603fdf7b\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"64f1a1077313e298\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"4c9fdd54671b96de\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"1ca41adb46b18ce6\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"01cc8d686fc3e873\",\"/knowledge-medium/src/plugins/geo/query.js\":\"49e97f94757e1a5f\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"bae84b581204c4b6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"0548d0108e7e4b46\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"df1bc55b515b1eda\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"5393b6d4a2df6488\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"417baf7d76209470\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"b7221825095c316b\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"4de52e2d31966f62\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"883a0ad236426730\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"5125189a8463e98a\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"c784d75cb668ea78\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"bb80a23bd26e741b\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"853150ee8c7110e8\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3cffcf6b31f83a10\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"cfb386c32092031f\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"2ff164c5d29da4e8\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"63677e7ff22175a7\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"57e77a6c4873e83f\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"6de512e7b3fd6418\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"62f6cb41bfe87bac\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"1390039bc6dc6e47\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"19e81ccb679ecde5\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"055e362cc8065b00\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"07e03720add01a7f\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"b23951d7fcfa7a25\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"8fc1658708603f49\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"dd2207c6d18492d3\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"8f5949a23f9a7f9c\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"aff5e725a652059a\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"d315b698c517343b\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"af3e253e9b955904\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"dd3117ee39ee03f3\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"16859280e2e0d78a\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"79340ec9289704b6\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"d134e1f055a15856\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"b10a401f117353df\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"235cade9198a0563\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"accceb9a3b9dfd14\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"8b0feee91b1c8582\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"3431455e5e7f88f1\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"a380acd77bc76c43\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"6f7087d64652ab66\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"1b1fc498f9fa1411\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"049a931c4e8737eb\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"ca3651f1c07a280b\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"9357f655bf3b6be5\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"79ee78dd6eb5aa38\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"d872829690357cb3\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"5e7ef205f64fdc4a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"d29f0b4eb38aa0b1\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"e51f05977e2a3906\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"b6497a4928de7deb\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"a24f13d88e5b3209\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"4101e543d5d9b41d\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"3aea641eeb9a3f63\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"f2ecb4533a27ccce\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"73c34c189f651394\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"cbf327a7b6a77b05\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"6a8caf990c90aaae\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"4cd45a1a980fba1d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"684ebd66591c8df7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"06eefbdaea7d88f7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e71656e643b92cd4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"bf1ef8b655700f54\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"738b63cbb2d59fc2\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"84de8830bcdc95cd\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"164fa7ca85245d53\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"ee59d2a087548e37\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"e275ec346a05311c\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"eeb490700d1c0995\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"5212b5e6fe95c142\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"dbf3e04a919b207d\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"881c82eacaa951e1\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"5509921afa4a7434\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"f050297820af67a4\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"3ae84f802dc126ed\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"c3ccaf59daf10fbb\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"5c5029b356c08fe4\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"46a38e57c2d030df\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"8bd16dae01baf2bf\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"97dada06e051e760\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"435dfe8a63ee18ad\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"bc1acbc91f694b2b\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"3aa5b9fc267e4173\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"5953c3e971023a30\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"e08c2bbe9886699d\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"1008d961195ce3fe\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"9f85d7bd875d4aab\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"99bbff3928653aaa\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"9c0de443e16e7156\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"d2206824e0bde0fe\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"18978f867a7cb2e2\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"4e4afebf5b31671e\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"5c0e5c864e5383ff\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"a496a19bbdfac758\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"03c52700d3e7ed4a\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"ff509adfc8d29580\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"5af7d73d830da807\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"9413489017b2c2c5\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"f295a430afd1b9e9\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"1f53288833ca1464\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"99e7b24f062ada31\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"8bd2e3f68cae3598\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"0e6bf61af35c5efc\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"76f70f452117c6d5\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"efcc7394745ac7d3\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"51d5e102c7b0c8dd\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"775bf2d0f9e94bf9\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"bb97d4b8b7c56837\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"769b9bd0050b1442\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"db0bf5871ab19b30\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"614343651cebeca5\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"e33c35bb16fa9d94\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"a3f79271b27ee5e4\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"d86194a4ed856282\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"50e42d272fbb4f50\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"bee052082f55161e\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"5ce80942f4adf9a5\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"1de9f2a41d8dd0a3\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"c03912d2ad56508e\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"ef9ab96077724449\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"5b2592d78485aab6\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"eade130284f61c7d\",\"/knowledge-medium/src/plugins/recents/index.js\":\"08685d744897a7da\",\"/knowledge-medium/src/plugins/recents/target.js\":\"9a60e0e9f9039ae7\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"9dd721c4c0a98956\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"1deddc1da620f25e\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"de79a757413c28fb\",\"/knowledge-medium/src/plugins/references/index.js\":\"844ac4832b19e657\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"477c029d782235bc\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"ccb1c76526b07359\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"0897536abb97464b\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"1d84a92d506a2e3e\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"de49d41adcffcd84\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"812fb990fe68e846\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"7645977096c81de6\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"94b3d8b1995778cb\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"d7e67a8ad66756a8\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"319fe02c275afe2d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"b32e1648909b65c5\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"ce60f63876c1d0ae\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"4ccd721ca4b77a3f\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"94f4698d00020bc6\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"40ab31a0a2964e0d\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"aff717bb42bfee09\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"431d8b822230181b\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"f63b77f34ba78864\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"b240cc1d7c15ce71\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"51b4e5ac235f2138\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"a5811fb9b674754c\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"03d9bec8c02d33f6\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"cc93c6130c6b59d8\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"d40bb3561b8dcf0a\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"ddc0c37e2215e084\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"c0857c91da8d2629\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"72aa72fbefe73cbf\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"9cda2fd6dd4c3be7\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"4902d2e64dd5f248\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"a776f96ee3b52ac5\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"dadf67daf1d44b71\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"c25960aefc307ef4\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"f02e26d3904c9a49\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"5edaa027a32a72bc\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"4ab142cf1bafa2e5\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"9e909cecf3967fa2\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"f0f34ebbf8bbbda8\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"ce0b26ee626f8c02\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"1f0ad5d7ed135c22\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"37fe7cbd5e391992\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"19e16fa821a04fe7\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"cc6e4ccbddd892f9\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"d111b02974daa768\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"9acf782b38b21a72\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"a1b721f17623a55c\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"a1c225350c06ca2f\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"87c1280df69b7a11\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"357ea72e74311bde\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"dbbadd303637ce12\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"69d73becbb373b2c\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"53f9dd9362f9afb1\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"b0885430050adfa3\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"5c658183c80fcd1a\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"b2e06957364bf0b2\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f9a74e05a087a9dd\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"209daed7477e13e6\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"2d82567b03f67600\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"e1e7d7089e74cb33\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"ba352f4713361684\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3420cf6d2e4e0809\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"4f01a01a06ba3ff2\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"9e23d85ec7632d19\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"78a7a7da372e8701\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"44167329d4a80d33\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"736ec6ee3959ffb6\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"561fd93572d57528\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"6607c043cfcf2675\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"090cee11a10da4fb\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"3711fd8206ed62af\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"34daed55974f6cdf\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"170fbf676db6ddff\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"edbcc3f39f6262f8\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"e7fc656925d0308e\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"6ba03fc8d347ee69\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"c61725c0764380a8\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"43ad91b358856836\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"65dec5b594ca4cb3\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"f89d0c67307fbd41\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"7ef87ae81473f3a1\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"6bff07667615fc68\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"21b5538521a8e7f8\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"184ed89c086c4bb1\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"ee6c3fa7e62ed255\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"b3f7daa9cdd5d172\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"681614b046c6cb31\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"4c275db26cb522bb\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"7b258d3e08ddbd14\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"0f2e9603f9daafdf\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"c732f17792ab9a2f\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"39dea7a0aff372b6\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"6df2ee1ac7090750\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"8505797e5cad85d6\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"7dc66864404c8688\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"eaf5a939af0c30ec\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"b5566b421ed8b3b8\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"83c939d881afa235\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"f5845a1bd2b3b8e4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"28db695dc10c36c3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"55327cd19e89d5aa\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"5eddef20af400d11\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"bd55c876609403b0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"fe7f129593d4d826\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"4ac07e737e74db32\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"1a5b7079f272a4ae\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"3727e6526758a048\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"bf2b30d99b4f8224\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"796707744e92061d\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"7ac1b20984301e02\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"44e750d92392fde7\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"8cdcd53cbf68cf1f\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"47af11098dd9730f\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"2729e102a1635482\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"085c2501cf1c8f61\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"7234c7bdc10e2389\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"1f8c835d9d3c08f6\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"c5915a9800a1a7e5\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"52a82f31ea31dc20\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"cd7d2b06f0bda73b\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"724353bb1c38e944\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"4180076ae5bd47cf\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"bbbc8e154f0ff87c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"fa5f03611a97ad80\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"f194b2b7ad720131\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"729396facd82fd7b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"bb39b4bfb6e1d3a1\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"cc48d598742b14d6\",\"/knowledge-medium/src/plugins/tables/model.js\":\"12150e0e0bd70149\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"7096bbd7da6962cb\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"1b02dea4fea7a0d8\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"46059b18e770a2e4\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"5c271d68c330b044\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"f1d9f9106a06bbe4\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"63dfee31b5fda508\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"2f069870f69b1e44\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"8e6c76d4ea40fb18\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"6e924a3cbe079ca4\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"cd0df5e8eb929db4\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"342ee550304df834\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"c8d9dab66de95134\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"1e6613d28d415f3b\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"8d81400d4fbfca60\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"d7f84b6985be2505\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"3d5dbf666c16d6d9\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"9bf673263a25e8e2\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"780b34bd1d160868\",\"/knowledge-medium/src/plugins/todo/index.js\":\"609f564005fd68ad\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"7bd562b73bc44513\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"6014a9d821286c78\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"def54f0b7e05aab7\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"1374ffe070edda65\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"838c852108adf396\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"5c1cda47a5f752af\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"2ebc39d2cc87e60a\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"86ad4d445f528ea3\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"9a1c79a70890b911\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"eda44953fff93dad\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"b1f0811b021a3144\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"ee61012121200451\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"dc0520c60e5ba58a\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"863a71b69a594c73\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"8ccb72915324e246\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"ac694ef3e621b4b7\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"a7a1a96384465e4b\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"706404bbef9f3ece\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"1795e478a88d46b4\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"4f71527142374b74\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"a1791008757ebc57\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"9985f2aa07eaa752\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"ec05f87c64400ab6\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"9b288848275969a6\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"966ea84c7b1e2d44\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"ec7eddd9ea9725a5\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"cf333bf7d4e75d54\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"1cfa86283b19e420\",\"/knowledge-medium/src/registerServiceWorker.js\":\"9b0c51771c3e5d2f\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"a148345f9417b14b\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"e9cb818b3140a7dc\",\"/knowledge-medium/src/services/authStorage.js\":\"63be299584936ba2\",\"/knowledge-medium/src/services/powersync.js\":\"1a645b7298d3c543\",\"/knowledge-medium/src/services/supabase.js\":\"f7f2fddd061b0803\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"46d732924fb388c2\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"4d862cd8c7f63133\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"542a9720f9e91f7f\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"1898c983642c83d1\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"9169e7645783be66\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"40d2a2729112a1e9\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"0e76ac36781517f6\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"9f9fb6df97e759de\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"f623f667b2f53a56\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"6e6c59bea45779b3\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"d607b0a057cd51c5\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"8843de93823ab55a\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"db683b842992c205\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"1400ca61b346a86b\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"5b2fdb9fc8224f62\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"2231b0be109b1764\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"91c7db77e6b70b56\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"d34dca023ee00a03\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"4dd5bbab38a92d0a\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"5022e616cd6d3d67\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"c633148654f6e980\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"6fb379e080a39c35\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"fa9a4485c837beef\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"d0139246ce0d7bc6\",\"/knowledge-medium/src/shortcuts/types.js\":\"f0b19c13e71db168\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"806cebcbf2c42b64\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"93b341ca1f5e1221\",\"/knowledge-medium/src/shortcuts/utils.js\":\"9aaa7ded79d7b4b3\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"3d289f30c2c465e8\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"793ac49928bdd9e5\",\"/knowledge-medium/src/sync/byteTransform.js\":\"94fb681a076345c2\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"c2a8d7ddef0ccfc4\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"eca821dec3326da9\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"920a7b639fbdb768\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"bd5d6b78d881cdf8\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"8df5fa0695a3983f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"0b14b5b6107a2dec\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"ecabe62a111f34ac\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e7d740f65370cc8d\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"320ebb4026fd375c\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"b623839ea0912f72\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"ace77d11738c1810\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"815d46cdf4e97579\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"f48ecfc5bafaddd8\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"641556b6db019703\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"8e3b16142586c6b6\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"f98cee9478640cc7\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"5a7e7584f45f3e7d\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"c2b88fccaad4334f\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"b9594e50e6e5dc69\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"c233939fc83c3da5\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"badbb1a9769facf0\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"72482e1ace25d90c\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"2c862c18a5fe4b36\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"f9f432b8261e88d4\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"4912acd7632da398\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"e4641d0a4c4ef30a\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"18de4ad1e7814108\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"3e6e066d98ec0da7\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"3f513108aa7f2c4f\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"0ad5a057c02a0daa\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"80486fce5cce21f5\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"64105560130bf605\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"0d172eb4fe02eb3c\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"2d0f2a23625f7d26\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"9c4bc7187947a118\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"ba45c974bc412c7c\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6c7d5360ddd2b648\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"de51115693ee5844\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"7066b7119a4dd443\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"15f62fc99171afea\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"2a3f4c82cc4def13\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"cb39d05de3b3a5f7\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"57674f637dbc9386\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"bd95e2db15419af2\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"1e3fbf709fee957a\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"f6fba33791e3fac4\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"3368cda379e2fcaa\",\"/knowledge-medium/src/sync/transform.js\":\"5d48e7b6e52fb49a\",\"/knowledge-medium/src/themeBootDefaults.js\":\"fd6b285b883d1e6f\",\"/knowledge-medium/src/types.js\":\"eee44c65c6706f50\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"a8e757a06f646df7\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"8c5fc562fc57b39b\",\"/knowledge-medium/src/utils/array.js\":\"62fbbb5a591b113b\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"f77d5695eac47003\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"48339f5efb7c49c5\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"f723255e3adb699b\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"f8bca61242fa60af\",\"/knowledge-medium/src/utils/callbackSet.js\":\"1b7aa18563873ded\",\"/knowledge-medium/src/utils/clientId.js\":\"5c2a61359ca44e05\",\"/knowledge-medium/src/utils/codemirror.js\":\"c94f653b336512ed\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"9f5fbdaed1edd762\",\"/knowledge-medium/src/utils/copy.js\":\"3d38edf9a59e6e90\",\"/knowledge-medium/src/utils/dailyPage.js\":\"75c6e5a4aa9f3f57\",\"/knowledge-medium/src/utils/dbForensics.js\":\"9b0638bc6fec144c\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"dd7ad1b35b7a2383\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"205808d7c9048341\",\"/knowledge-medium/src/utils/dialogs.js\":\"f29c2e3d191c2d6f\",\"/knowledge-medium/src/utils/dom.js\":\"d82a8706d5aacad3\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"d59c2faccca9d6cb\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"bdc3014c8be3061a\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"274d792475e57ad4\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"921173de6e7b082c\",\"/knowledge-medium/src/utils/flipSlide.js\":\"2c98b0b4ab6d7b7b\",\"/knowledge-medium/src/utils/fnv1a.js\":\"66d77f2367df1dc4\",\"/knowledge-medium/src/utils/formatBytes.js\":\"bd5f3200d2a97ffd\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"19d7538d0f5a3b9e\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"61a0aedcf69c88e5\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"de883787e890bd2a\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"73ed3d03ea0a31fc\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"425b66754bcb8f9f\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e43df7353b83998a\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"f0f275200178a830\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"7aeac6a804fab537\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"2c029001541e68ca\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"bad88f12c5bffa53\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"ee0fef33afd6f3ac\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"bdbde2105ec48ea0\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"5961d3d5c5f5999e\",\"/knowledge-medium/src/utils/markdownParser.js\":\"55a04a63b0fcf2ff\",\"/knowledge-medium/src/utils/memoize.js\":\"169d1a5b37e2f784\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"24e62f4fc1b104ab\",\"/knowledge-medium/src/utils/nameList.js\":\"e13cfd370496a20a\",\"/knowledge-medium/src/utils/navigation.js\":\"62537cc2d8bcc6a1\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"3444558521d3350d\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"7e83739b36c55133\",\"/knowledge-medium/src/utils/panelClearance.js\":\"b686ca1563422435\",\"/knowledge-medium/src/utils/panelHistory.js\":\"85db1d1b43957e75\",\"/knowledge-medium/src/utils/panelLanes.js\":\"13ed84dceb7964aa\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"11c88e8999e4b1a8\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"bb19541e8ea7d44f\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"e6e97be37cf35ef8\",\"/knowledge-medium/src/utils/platform.js\":\"05cf47e9a2143beb\",\"/knowledge-medium/src/utils/pluralize.js\":\"858fcd9b8ee5a64b\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"07f0699509743395\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"42fd33b0557b1225\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"81ebd7dbd9218e29\",\"/knowledge-medium/src/utils/react.js\":\"9ff6032bede0cb96\",\"/knowledge-medium/src/utils/relativeDate.js\":\"25926401f0a413bb\",\"/knowledge-medium/src/utils/relativeTime.js\":\"4dd5b617d56c38fa\",\"/knowledge-medium/src/utils/renderScope.js\":\"9f04e17ce08fe5c2\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"533fcc37dd9c0435\",\"/knowledge-medium/src/utils/routing.js\":\"bbeb5cb7a484f3f8\",\"/knowledge-medium/src/utils/safeMode.js\":\"619ced87bd53fe23\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"331d5df1820cfc5b\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"118a1e214bce7f13\",\"/knowledge-medium/src/utils/selection.js\":\"967adc133e028965\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"b9f3ea8ad0c920b5\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"e059f98cfe5d64d8\",\"/knowledge-medium/src/utils/state.js\":\"59d6dfeb613bb798\",\"/knowledge-medium/src/utils/string.js\":\"c2e11eb7cec4a721\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"7dbcb57d6708ded0\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8bd06d6751d36d8c\",\"/knowledge-medium/src/utils/toast.js\":\"72fe21aefbfcaa63\",\"/knowledge-medium/src/utils/toggleStore.js\":\"e26a7b308e39cb22\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"4be8916fd5ca1d78\",\"/knowledge-medium/src/utils/userActivity.js\":\"3fa092d57486fd14\",\"/knowledge-medium/src/utils/viewTransition.js\":\"cf66c0183fb20b64\",\"/knowledge-medium/src/utils/viewport.js\":\"727f36dd24183a3d\",\"/knowledge-medium/src/utils/webLock.js\":\"fe6804b914f4327d\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"53730a5776e36c2d\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"892affbbecccde82\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"23d4e01eb7be9c35\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"203f334793f9bf76\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"ee7a9516b89f34d8\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"f14d2a976ba94f20\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"473cfd31239ca44d\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"e892ddd6db1e39ed\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"3f13534e446d597a\",\"/knowledge-medium/src/vendor/react-dom.js\":\"5f89bfe6c8d7157a\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"af68db1cb0c13bb8\",\"/knowledge-medium/src/vendor/react.js\":\"cafd7beed7118b10\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

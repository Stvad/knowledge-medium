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
		buildId: "2bd3a454d8a3-21f7ba08",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"bad38fbdd8048ccb\",\"/knowledge-medium/index.html\":\"bad38fbdd8048ccb\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DhVWxRyG.js\":\"46e362384c5c0738\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"4dcbb6939187ff3b\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Che2kDkM.js\":\"968f255caaf1a51b\",\"/knowledge-medium/chunks/FacadeVFS-CLh-c4Se.js\":\"816a5ba4ca747af0\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BkaryVY4.js\":\"1ca00b10dfde24e7\",\"/knowledge-medium/chunks/MemoryVFS-D0UZzGhh.js\":\"2660e7573b31a08c\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-oSoz5rn1.js\":\"8d46727564cbdb65\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-Cx4-Dhuk.js\":\"9d6598972e651bc6\",\"/knowledge-medium/chunks/Preview-EhRfcZQI.js\":\"6545b8589455e15a\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B5zg2bfF.js\":\"db915b760fae52b2\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DzY915M8.js\":\"8de5315a948e9f4f\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-ClXFjfcn.js\":\"5b8fbda5ac451d6b\",\"/knowledge-medium/chunks/freezeExtensionImports-IgXAqBYT.js\":\"2a0996c51af98ef8\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BeqHD6bC.js\":\"3b3e7fbca694725f\",\"/knowledge-medium/chunks/react-Bn75ZqIv.js\":\"3ec332cc0e9f2a11\",\"/knowledge-medium/chunks/react-CAKYEw_5.js\":\"d3b4ca74a17857b0\",\"/knowledge-medium/chunks/react-CkYnOvyX.js\":\"53e58f9160d510ef\",\"/knowledge-medium/chunks/react-DRDU9gAz.js\":\"9c2288510e46f164\",\"/knowledge-medium/chunks/react-DuHP-pkC.js\":\"220510e440947364\",\"/knowledge-medium/chunks/react-Dv34MZak.js\":\"d29b124dd3bb4091\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-0TL-aMMG.js\":\"375b545e02dcfc95\",\"/knowledge-medium/chunks/react-dom-server.browser.production-D872dg1S.js\":\"e78e02220fa99a78\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Bzo5W2p8.js\":\"5d317fa06f1dfb65\",\"/knowledge-medium/chunks/react-z_CBiUBe.js\":\"e4fe15ecd119b383\",\"/knowledge-medium/chunks/server.browser-DII9q4U_.js\":\"ece7bbdd483f5e81\",\"/knowledge-medium/chunks/textarea-B99yR7jl.js\":\"854cebe37670b3a8\",\"/knowledge-medium/chunks/ui-BtEfrwX5.js\":\"ac07b8cf307bc4c5\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"803b831f2185465d\",\"/knowledge-medium/src/appUpdate.js\":\"7b17d3f526b60c44\",\"/knowledge-medium/src/appVersion.js\":\"f39397affcc5d4fa\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"3ab98ff7ee0c9f39\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"ed16fcd12659fde6\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"e7c0fc98d5553b61\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"08b11df8a5405844\",\"/knowledge-medium/src/components/BlockComponent.js\":\"ca88290cedc47c85\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"1dfa9d86c8cbce59\",\"/knowledge-medium/src/components/BlockEditor.js\":\"2eeb2777ad1a4ca9\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"85cf192675cadd23\",\"/knowledge-medium/src/components/BlockProperties.js\":\"46836012dc475aad\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"98016a439e0dc2c2\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"4ce90b23b1be240d\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"a931649b21942b1a\",\"/knowledge-medium/src/components/DividerHandle.js\":\"08a16aedca95b22f\",\"/knowledge-medium/src/components/DraftEditor.js\":\"7a4682b40ac9c722\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"9544452aec863814\",\"/knowledge-medium/src/components/GutterPill.js\":\"5442d53286b79e85\",\"/knowledge-medium/src/components/Header.js\":\"b301f530caee71c8\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"c353f7f0f2016ecd\",\"/knowledge-medium/src/components/Login.js\":\"6362e21da403aed1\",\"/knowledge-medium/src/components/SourceReview.js\":\"ebeefaee9b67bd85\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"198b889e44a822dc\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"1c6e53dde9217fb9\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"98b03161f38c5ec0\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"f6679f6f2b9eb285\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"47c61b3693f1c671\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"3a9a26a009910227\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"461aca355acecaf2\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"1f149c8cc23ca1dd\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"e19c4bc2aa5151f3\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"a0229c6e39a10c9f\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"823e334f345fde58\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"8406f9f7686e319e\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"efef9bcb096d6451\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"d2a0e818ac0793e5\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"1e887e6c75882930\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"a1b971b7b93b3b3c\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"fc65eb5be4ea5961\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"549bcfcd63d10d97\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"1b81132544f46698\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"558433dcac1f45a0\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"8e332dea93e856b1\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"77400deb2d65610a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"08a279b58cc69015\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"2eafc4eda515d6a9\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"452e3bd19510c9e3\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"1a446df958801b6d\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"6bf2a0c3bb34d3d5\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"cbeba2270c7b4ef7\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"61757e868426517e\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"7d048b47bb0ffca3\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"93145aa49a49a2d1\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"51b82a80b4c4eb37\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"93620c4cdf3e5830\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"f0efab2110543cae\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e9806f5a4d7eabc7\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"98ce9b26ad2fb280\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"1a7f575e662b6a6f\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"e12f1106c3af6692\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"4762ab7af540c849\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"44cbd07f8bdd3ec3\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"247ae3430c8eebc9\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"aaa2065791ac2fc4\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"288657686abab90d\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"5f987e0fd3d7c5d6\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"694d66fd57ef2f5c\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"477a625ba416555c\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"877f5d3b8d925ca1\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"ef839291c369aae8\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"2ed82615546209e4\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"2bc5fed7cb9e3901\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"f2049724821f438c\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"5ea57d6829528529\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"3d14a38d0db21868\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"adeb6b13512993a3\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"f67ea359665599d1\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"9b05759f375e6000\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"6f4ddbd1ead86ab2\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"a675906f2433bb21\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"47a44fd0b92c02ca\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"0facdcf7345b43d6\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"5a3cf2a4e8da7632\",\"/knowledge-medium/src/components/ui/button.js\":\"9c997ec3214c312e\",\"/knowledge-medium/src/components/ui/card.js\":\"e9af6c21453064a5\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"ed14e87a31bae4c9\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"60c8ad35c6eaccad\",\"/knowledge-medium/src/components/ui/command.js\":\"049d6067eb080b88\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"c7b03e68c563b5a0\",\"/knowledge-medium/src/components/ui/dialog.js\":\"d76df950940ce1ce\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"841f474350c4b3f9\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"58f9e77dd8023ce3\",\"/knowledge-medium/src/components/ui/index.js\":\"0b0b2704566168f7\",\"/knowledge-medium/src/components/ui/input.js\":\"9c2cdb282c4a9676\",\"/knowledge-medium/src/components/ui/kbd.js\":\"072fb46fa347a188\",\"/knowledge-medium/src/components/ui/label.js\":\"f7f5688a9c09e309\",\"/knowledge-medium/src/components/ui/textarea.js\":\"433df3dfed456001\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"86b97b9e68f5159f\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"e785f2a9a2c52681\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"af0d6a2d413fc879\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"417729bdd4b0e1a3\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"22492fbbd47ec85c\",\"/knowledge-medium/src/components/util/error.js\":\"71d7fa02ae19b35f\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"000122755a4d71d4\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"afa70dc5c8b33e6d\",\"/knowledge-medium/src/components/util/suspense.js\":\"ee7a4e4df9f9e4bf\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"0615e0b399be3732\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"8e52d2acd34cf040\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"a8d43c66528d210c\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"b6ed33f56fb1673a\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"c5b32c2aa6ec974b\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"392ecaba34f83354\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"1d4d9d044a54c6ae\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"8b1f1df9afe8be9d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"1b138c5965a0ec2d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"8d9b6e0da7258975\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"1831d1d3c6ecaabe\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"217df6d33c3eb2a9\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"d54045faa55011d9\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"2f5dcf6ed679aec6\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"e66d62b37709a130\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"78e94dcf4ad0fbde\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"6903bb8679c2f47d\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"0d6e77ee9e7d7452\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"bb6813d26545170a\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"9aedac83c8ab2a6f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"1cd6fa85504e6ad5\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"a9ac71d655f393ae\",\"/knowledge-medium/src/context/block.js\":\"08930fc5bdc54841\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"6f15ad63b16b37b4\",\"/knowledge-medium/src/context/panelControls.js\":\"33b3427d87748cc5\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"0a12b730e3d4dc39\",\"/knowledge-medium/src/context/repo.js\":\"96971e4976f480eb\",\"/knowledge-medium/src/data/aliasClaim.js\":\"b90b466b8f11b23a\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"dd8aa1a56daaf8e3\",\"/knowledge-medium/src/data/api/blockData.js\":\"b06a480ebdacf2be\",\"/knowledge-medium/src/data/api/blockType.js\":\"0fc2d2654d77f5e9\",\"/knowledge-medium/src/data/api/changeScope.js\":\"9692eace95c28010\",\"/knowledge-medium/src/data/api/codecs.js\":\"f330514d1dd7cead\",\"/knowledge-medium/src/data/api/derivedData.js\":\"4f32fc510308876d\",\"/knowledge-medium/src/data/api/errors.js\":\"ec4bfd8136b375b4\",\"/knowledge-medium/src/data/api/events.js\":\"bec9b870e97a80fa\",\"/knowledge-medium/src/data/api/handle.js\":\"5cddf803a677904f\",\"/knowledge-medium/src/data/api/index.js\":\"58448fb727daf99e\",\"/knowledge-medium/src/data/api/mutator.js\":\"6c60b8ef5fc0f5fd\",\"/knowledge-medium/src/data/api/processor.js\":\"ad8f74f487f6b0ec\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"8773b5aaeb5c7c96\",\"/knowledge-medium/src/data/api/query.js\":\"9bb48ebdbe28f68e\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"d80559e899152521\",\"/knowledge-medium/src/data/api/schema.js\":\"5cddf803a677904f\",\"/knowledge-medium/src/data/api/tx.js\":\"5cddf803a677904f\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"1b947242ecc2119d\",\"/knowledge-medium/src/data/api/user.js\":\"2bad5cebaea082bc\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"c95df3896e3b8a6f\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"cb519cd72526e36d\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"f39b959fe0382a0b\",\"/knowledge-medium/src/data/block.js\":\"5624694b20e94369\",\"/knowledge-medium/src/data/blockCache.js\":\"8c0ab6ac45deee8d\",\"/knowledge-medium/src/data/blockId.js\":\"51ae4e17f05e65f1\",\"/knowledge-medium/src/data/blockLiveness.js\":\"7b7620022e7dc9e9\",\"/knowledge-medium/src/data/blockMerge.js\":\"f93695b2984af624\",\"/knowledge-medium/src/data/blockSchema.js\":\"76a19a999d35094b\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"eb3ca14dcd93ae34\",\"/knowledge-medium/src/data/blockTypes.js\":\"7e87c0df9054262b\",\"/knowledge-medium/src/data/childrenView.js\":\"de1d8d72a68761ed\",\"/knowledge-medium/src/data/clientContext.js\":\"420f2d1d2e26e80d\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"78ce6fd572a4da26\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"22545ebf0405ce50\",\"/knowledge-medium/src/data/derivedIds.js\":\"ddd0e71742b220fb\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"f9f47d5521c5a9bf\",\"/knowledge-medium/src/data/facetBridge.js\":\"2880a6b3f4fb7122\",\"/knowledge-medium/src/data/facets.js\":\"693e890757d15c15\",\"/knowledge-medium/src/data/globalState.js\":\"674df5058dfbf421\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"bb396fe874c7cb2b\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"0909c53aed30fdea\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"fd89d476c05d3e2d\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"e7583d89daa4d6c7\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"e4450f2904f6afde\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"5db12e3536780cd2\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"0d7e116185a8df54\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"83e6e7e63839ce8f\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"02b504e4ebcbd19a\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"1db39bb536a0871c\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"62030085b139206b\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"ee90b3e6fd238de8\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"1fc4d170523f70ad\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"202a177bcfcddac5\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"7e3c59ebaf22f39a\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"8c51cb5772ba034f\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"8aa378510a0837b0\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"bbbf2e1e1637822e\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"e19b4c80dbad1dca\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"188bb3de53db8148\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"1375f0de04c72a6c\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"1c0b6a721ef96e78\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"aa51649b1f6ca946\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"b44e47fe86563f72\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"738447cdd98bb49b\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"0944ea626b4f2f90\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"643bcc86102c7544\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"bea4877d7f62e2b4\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"e75ad7e81a7bb7f0\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"a30243b311154fd9\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"9e15e58be60f2017\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"5d8a2ee32c9c0b44\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"3a39498645093758\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"39fa0aa49eb37103\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"b980d7de83d60179\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"175d0c880cb4ef72\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"07e96254226e1b05\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"f282c85e8548a9a2\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"ba8e913a85f2a09b\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"799c1f85ce716f4d\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"f7ef2495d0343b0e\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"ad9349c17277d999\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"127d74b719f37869\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"fc2320b2c79cd871\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"7a91e5a700cbd72b\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"9faae62409725f32\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"f5bdc4dad7da79d7\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"45eb770489bf0125\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"734209b26ad7b718\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"9270f05b502b5e0f\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"0f3fa403a2bc750f\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"9039a95d7a03b209\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"edc5315f204fc0d2\",\"/knowledge-medium/src/data/invalidation.js\":\"4101d087d93dec14\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"cd5f82d8f58bd9cb\",\"/knowledge-medium/src/data/kernelPage.js\":\"15ea792dcbddf1ae\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"ad62437cdb20a650\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"af47632fa1a7bbb6\",\"/knowledge-medium/src/data/localDbStorage.js\":\"01be7811cf087fc4\",\"/knowledge-medium/src/data/localDbVfs.js\":\"a5c7a965b796e227\",\"/knowledge-medium/src/data/localSchema.js\":\"192e26a9c2aa0a72\",\"/knowledge-medium/src/data/maintenance.js\":\"b0150deda21031de\",\"/knowledge-medium/src/data/mergeProperties.js\":\"657ecead9eb9be04\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"59ed759e3c8bf5c8\",\"/knowledge-medium/src/data/migrationsPage.js\":\"4e5fc60efee0672a\",\"/knowledge-medium/src/data/mutators.js\":\"961feb2b0843d3c8\",\"/knowledge-medium/src/data/openEditorState.js\":\"ce72303c4ed05df3\",\"/knowledge-medium/src/data/orderKey.js\":\"ebdc295deb23e11d\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"86855042a403ccf5\",\"/knowledge-medium/src/data/outlineSurface.js\":\"8f403642cb1a0230\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"905ca3b8f2adfc9f\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"d011a2573bc11ca1\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"c5e40b12d63cad4b\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"fc784827751c4153\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"9cf915ec55f4e41d\",\"/knowledge-medium/src/data/properties.js\":\"2e7b3de0d2815036\",\"/knowledge-medium/src/data/propertiesPage.js\":\"268b03bc76ffcb51\",\"/knowledge-medium/src/data/propertyChildren.js\":\"6264610e18c1e7d0\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"ab94a111d918c065\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"f89cccd9aaa4dcd1\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"41681ef09838e8fe\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"903b24703f5e3a4c\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"c15c5092db143b26\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"9493e7951e2346e8\",\"/knowledge-medium/src/data/propertySeeds.js\":\"a05d670a5e44f139\",\"/knowledge-medium/src/data/recentsPage.js\":\"6892170ccc3d3c84\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"e5c4734fd9bee97c\",\"/knowledge-medium/src/data/referenceBlock.js\":\"997271a15e86a707\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"14795655c427fd54\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"cc497ec415fef139\",\"/knowledge-medium/src/data/repo.js\":\"5af3ab7c610b3db0\",\"/knowledge-medium/src/data/repoProvider.js\":\"3199a282a372d858\",\"/knowledge-medium/src/data/rowProperty.js\":\"5ce02b7b37e8ebaf\",\"/knowledge-medium/src/data/searchFilter.js\":\"9de13bf0d0c84290\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"e53228c1b8ba4852\",\"/knowledge-medium/src/data/stateBlocks.js\":\"4beb124c42d6eb6a\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"c30ff3d17d147b51\",\"/knowledge-medium/src/data/structuralInsert.js\":\"8828887ebc8091c2\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"f8dec2d126dcebd0\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"33c0cdd8a07d44ac\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"30f2b26ad3bef134\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"d6cbe44a0f23aa05\",\"/knowledge-medium/src/data/targets.js\":\"f3f5d8f490efe6b8\",\"/knowledge-medium/src/data/typeColors.js\":\"8a1657b8bfe6295a\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e0a2881c75d132c5\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"b52db13d993a9a85\",\"/knowledge-medium/src/data/typeExtraction.js\":\"15f26c6583f5a834\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"6f14544a95fd13c7\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"c3c616740027f2b6\",\"/knowledge-medium/src/data/typeSeeds.js\":\"ad0b7a6cae0a9c5d\",\"/knowledge-medium/src/data/typeTagger.js\":\"9b25b8721d0f3302\",\"/knowledge-medium/src/data/typedRecords.js\":\"7b460cd12b9b58bd\",\"/knowledge-medium/src/data/typesPage.js\":\"e77e4a0a8c6607c4\",\"/knowledge-medium/src/data/userPrefs.js\":\"12dc3a9c81aa8d19\",\"/knowledge-medium/src/data/userSchemasService.js\":\"49f2ec19042450dd\",\"/knowledge-medium/src/data/userTypesService.js\":\"a67922aee18eace3\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"28cd03c28e2f602e\",\"/knowledge-medium/src/data/visibleChildren.js\":\"182d5f2dddfe1401\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"d0934ec3b4edfe9e\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"9c38939680223632\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"939e7a4251d30981\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"8594036c98d4fa43\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"414ce8eb85763d33\",\"/knowledge-medium/src/data/workspaces.js\":\"653d93a414bec834\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"9435ea1ad1cf2e2a\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"644640a663f35900\",\"/knowledge-medium/src/editor/atTrigger.js\":\"1b1e4cff65678601\",\"/knowledge-medium/src/editor/autocomplete.js\":\"9dbd93dcfdc622d6\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"d273e21f2e7b6e5b\",\"/knowledge-medium/src/editor/contentFlush.js\":\"f74f476db60a01c6\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"59ea976798942613\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"9de53e0ac203f164\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"ef1029dd434dfb91\",\"/knowledge-medium/src/editor/insertImage.js\":\"9574bc6110ba47e0\",\"/knowledge-medium/src/editor/openReference.js\":\"8bdea7e299d2b7d7\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"76965b4800cd9015\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"629355360491bba4\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e09c3cbf2ab7557a\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"b24e26c7b552a7ee\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"c668700f7124ca82\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"af9f29a300507742\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"917c429b8f7bf938\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"c2b45b9ab71d5da0\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"321b497455f8c49b\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"a0972eeaffb66b83\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"c6b1d78a19ffc5a3\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"1c0d4b05dbcf50ad\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"c72aa1708b858b46\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"6721ccb5ee9f8a5d\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"ee531671b2cc3b23\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"0078f9d0dab7be45\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"3c6ba362f06203c4\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"88dc4ca4caf08739\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d7804b1d8be981df\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"a38764a235d82753\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"ed4ea1709eb36a8a\",\"/knowledge-medium/src/extensions/core.js\":\"c03b758315ec26cc\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"e5d201b27450566f\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"3992f1453f98e444\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"8d3285ce2821d07a\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"abac63e9c9471fe1\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"c647d6ce2b2435f5\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"2ae1ae1f05cf2c6a\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"d9a7a21ef60f3b86\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"578093182d226ac5\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"a33e39b68c34704e\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"49f7ec1603c69dbb\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"a7f83a7277116bd5\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"1a1746dd2d203fda\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"6e83bdbff84070ee\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"afde45e657302c5a\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"6fa2fc40a3c8e85e\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"e230ee13458ef3d3\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"e19456ba7d78371c\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"b6dabb7394d32ec2\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"d010bba55aedcb16\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"78242a43e94588ae\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"d0c9c0527a9df9bc\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"dbd08fc746b01d8b\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"f543dd81ca1a1e0f\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"104796eb85a9464b\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"8cd54398a674d8a9\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"bf7943f8f56ed8a5\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"9a7a615784bc706a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"9aba5ca42d0de570\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"cdc2292536134a55\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"b635301684d158a6\",\"/knowledge-medium/src/facets/facet.js\":\"1bb0f045c6522649\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"bdb7422686c9e1a4\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"64cf2ed89dc97f33\",\"/knowledge-medium/src/facets/togglable.js\":\"257df8d03a28ad17\",\"/knowledge-medium/src/facets/variantFacet.js\":\"7a2045a1574f215a\",\"/knowledge-medium/src/facets/verbFacet.js\":\"efd359f918a06c16\",\"/knowledge-medium/src/hooks/block.js\":\"c732070376fb5682\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"f9bbcc15f87638cb\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"81e14ca9b7c4d291\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"4c4f4b5361728e62\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"96ea8cc716bc389b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"2ead8aeba608e6fa\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"fef3a3c3db710f07\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"2fcc27beaaabec85\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"c64708d6125d08d8\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"3617871109f8db26\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"375fe6344646ff81\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"c874708d58385de5\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"adb70ebd1dcfdd1b\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"99939c0a41c2f586\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"ab25909aa03c3342\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"c4676cde899b59d0\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"10b1bcffce3e68a0\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"3690a472f282066e\",\"/knowledge-medium/src/lib/utils.js\":\"55d72cbdd88107b8\",\"/knowledge-medium/src/main.js\":\"86c5b8e0d1631484\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"0d19ee93467afcaa\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"2335bb1fa800d327\",\"/knowledge-medium/src/markdown/context.js\":\"b7dd7874ec61cc1a\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"133ce6e6416ce4e7\",\"/knowledge-medium/src/markdown/extensions.js\":\"f76316b21f79072e\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"a0b22a4f00b58534\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"ee25d952aef79bab\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"19d843ddc49ec15b\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"31d0cbde5a1a9bca\",\"/knowledge-medium/src/minimal-editor.js\":\"2a0c658460e731b0\",\"/knowledge-medium/src/paste/armedCut.js\":\"89beef851d32aaaf\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"1f5bae18482c0704\",\"/knowledge-medium/src/paste/clipboard.js\":\"8e5e0dac36e9a5ce\",\"/knowledge-medium/src/paste/decision.js\":\"269a5da3be637f3c\",\"/knowledge-medium/src/paste/operations.js\":\"a20a86b891b17bff\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"73547363706a4cd8\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"216f3d9937a0031b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"da71a83fd9501fbd\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"51770be83b5707d4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"52c3b92e6cb2f306\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ecea948816245281\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"498aa20cd177d353\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"ceaeb0fe2faa6c87\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"83b81bf82d8a3baa\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"f6c3a547d3c8f3fe\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"fa06a8baa7ef4177\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"667f8f5c71e485d5\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"4ab894567ba33fed\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"10b5494efff7e7cc\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"2cb7f1d61d6388c7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"7cefcd8c1f022675\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"d71dd61de426ef9c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"f7f064512b025094\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"db79eebd66430183\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"2004a7082b6b8bc7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"672041976922977a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"dfd8df16df2af33d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"201f255d12464f14\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"d109a55f0714f7ed\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"80b53c29f57ce55f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"8cfdd8deb9fd333b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"367cd9ee12e32ced\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"cfbbe871c69b2875\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"2cce9b9499e4bdd8\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"b835c9d6aae597cc\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"a5b5579d86b0e83a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"f06de35c1cf8c1b1\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"cd543217e844f73d\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"b2e0a742ed02efca\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"db60c2109e348b8d\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"de2a275287c17658\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"e7858677bdea6485\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"fd8f8dffa9c6214a\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"dbe5fcd5c8d782d0\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"b5340ffec3cd2fd3\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"3e08633d8dab5de5\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"297ed9ebcb7830f6\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"61b53e040abe184b\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"eeefd9d3607cc1a5\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"4086e0f88d8ff38b\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a7dd243ac221d307\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"5479d1cb8dec3fd1\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"2c291dda2bf85b2f\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"d07af96289bd5e99\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"8e7f0d63c7b952d9\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"5dd38a111568d230\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"d83a5c680ea645b5\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"836f798480f63072\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"0b99e899036d7a98\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"87771a78a6ee20b0\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"8e8774ad893f11a6\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"0acdb2c738d28428\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"fadf0b398c29c2c8\",\"/knowledge-medium/src/plugins/alias/index.js\":\"f1e19ad254899ee5\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"0711f816ee2affbc\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"258d66d2e41be924\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"70276394251faf95\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"8439c49de5225649\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"eaa61e134241eb86\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"03f1ded531beb398\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"05b71468d94b110a\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"9886677932053ab6\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"4ee9011a69099bff\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"babe9900566d52a3\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"e04b4bbabdb6df3c\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"e916caee80f7342f\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"01098c4aa2ff8a01\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"8eb4daa8c4bcc424\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"1e4404ad2550779d\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"da4435579aa67923\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"37f741baf497e33b\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"20e5b18036923dbd\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"c755eb8d68bde4a7\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"9bf1874d05236005\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"1b1b0cee8f0ea4dd\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"b2dca6f5875928f0\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"d7b62869369495c6\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"f1cdfa7f6fd9e256\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"869303e0a8104b74\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"135a17b15cba5c53\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"ba0d550d77f23773\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"8e8aa3fb66e185f8\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"1927ff57d08affd6\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"6e8a1c23743ba700\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"d785c94eb75a28a1\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"1ad0d0daf182c980\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"df16c728c61f491f\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"af40beb936f32f65\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"b66087311509c3a8\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"7bd7034e41eb7638\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"cdb6fa42c815354c\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"e2298e3dc9621331\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"767984c7390295cb\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"96d9e390124f0071\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"6453a49f8701e827\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"5f40ec73fd01d736\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"ae29cb931301392a\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"97c6d903d9fddf46\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"1718b9a55cb309d4\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"d176778c1c9336ae\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"613692ce7950cf60\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"bfbaa21a20da7305\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"b051d8f8854f095a\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"5bf57a8c2ada3e27\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"883fdf98491a8444\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"3588619ebc369f53\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"6d1386e267d8c474\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f2be18d4c05bc711\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"45abdbae9d782ab3\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"ba67145062648686\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"8e0d3ba04175b8a1\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"64683694318fcc98\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"0de886c479b52b89\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"0d97fc48c0eb1520\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"b2b66f701bc408e5\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"6fe3fb798d76d41c\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"c128a27ef775cc20\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"1cc934c27c8bdad8\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"46e88ba05aa5f5a1\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"4ac37dddde4e2f8b\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"1a266d8d07bbe82a\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"1431d5ff9da7ae96\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"ecc004deac6bafe4\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"bf6b20dc8bc6e0e0\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"9e0b5932da7ef52a\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"57a649f8705a3a96\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"ad0d72a76a7dbec9\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"4c4618301640920c\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"b28fce58cf30fdf3\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"67f3840c1029cdeb\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"0d4fd760c9308dd9\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"c11d707a35bd23d6\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"1965b4b57ae236d2\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"77a270bb6ac99db4\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"e99f366b0303f250\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"a5267cae1c678248\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"14d476060a3c7ec6\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"332d01ee62164ae1\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"08b753c566158b38\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"077095dbf2a56be8\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"749dbe922f47ea7b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"fdd7c5af512d49ce\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"5367176646b147b3\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"3350a29a5f6b49fe\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"e444b54b9ebc93f4\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"2c33a07292fddb44\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"3edfad4312a7bb4c\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"f466480fb57fd0b4\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"c0169bc250d86ece\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"c265b31320f4a15e\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"5f92302d4c957ece\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"a27e2b801cd653e4\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"9a77902a6b3956c9\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"1cbfa52a216ecfda\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"11fafa4f526a3fe6\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"c51756e6a26f1238\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"dfe9abca60a89096\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"6f3a3256e94c1a7a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"e2c138d0e948e776\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"ab65d18be82c0ba5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"7a0d93ffe4ccd562\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"0b2adc6599530a10\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"3d9695697b220e79\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"352a2753a8bf7b1b\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"5b9b270426140524\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"b6a8844cc38982bf\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"e999c0b0cfa9eb53\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"7e48c02c1c08192d\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"2bbafe7dde8b9b93\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"8d7d4bd506b3a786\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"1f84ef27e4352ed6\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"31eba43af6b2462c\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"8f8523fcfe38c531\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"240e83344674b668\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"f73948cc5163022b\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"5edbc72daf071328\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"e29ad3fcb06a1d56\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"5cd8221b63bad7ff\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"0149b31a56be1441\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"cb4303a4d26b5ba5\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"7c62a27cb1545205\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"46ecc095d88605ee\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"e4424cecd9ec21a9\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"18c69cde8fa42ce7\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"bc5c3f0fadbb8c53\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"fd1a42545d0d9681\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"48e37d07bfee8c34\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"ac0cdda4cbe0f674\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"8903c781173662ca\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"d2986ef72606531d\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"abcfd68506580398\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"71a0c6260281599b\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"5d7e1189d1621f6a\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"fbead1bc5d495569\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b50d4632b633ae5f\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"8567ea19eaa1d420\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"0e6a366405699e1b\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"b70b87aea846097c\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"02509aeec1ee0a38\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"8bcefbf8afb48bbc\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"03f78eda32b93597\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"3f29fe28ea717640\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"8995289d75e7059a\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"604af4884e4b4afb\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"6adcfda8a6ace039\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"fbe25fa700444fe1\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"830743d77d709d68\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"ed98fbd3dd1f87ea\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"dcda906b9657357a\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"a94ff9a90ef1574c\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"cf0881cf2be726a0\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"746dd564b05510a6\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"03702bc828485752\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"b175055d81ed036e\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"ad024a5927e95434\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"053c62b1cbacffe9\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"155c9c55efda42e8\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"21446f380c5c8b49\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"e97ac27d28941523\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"76953c88240d60b2\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"38bcec19ac8167f7\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"e4db4f6a6782725a\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"b6a501674704e42c\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"474b868bb724df1a\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"d65dde28ce084bdb\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"1fda229ebcd1d42c\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"ce9ddcf62169a3a7\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"7bcd5e3b35f15b3f\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"51ba440b288f3e46\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"76722e8beda6a248\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"1b291b76c9e43256\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"cace43077ee3c53a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"746d140e94ca64a0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"0e1664a840d71151\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"1b1030e40e6036f3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a397ef08a7a3fa5e\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"e06cc5cf045e26c8\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"253358c2a1702dee\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"9060a35bc7b87bf9\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"ec845844a5025fcc\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"3041add272cfe081\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"98ed9e5d5eebc1e6\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"69f688496523cc89\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"1e72bc4eb9bb92aa\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"788c70a449530938\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"9a25beb12528da76\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"833514cddc333a41\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"0c67b9283ccb453e\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"5486355e261663c5\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"164dab0fbcd0a52a\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"282de132fa5142ba\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"0b3856910c2ddc80\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"e1b40dbcc1251bad\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"72fac2e8e1b304bc\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"62d7c160490af0ad\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"01532939a24a61fe\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"5400beb8d1d0ba03\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"79ab4d3ef827712c\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"fa5e9e8ccb7b8065\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"73504e2c361644ab\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"3c1b3d8b2debcbcc\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"8f18c6c5d6029208\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"644fba0df884d736\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"eb805fd9df51bdbb\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"e8149e14d3b7b088\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"48f69920ec1bd016\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"9591ab9841f151b9\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"71bec37be7ca42b1\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"40b7e36c57188b75\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"6a7f4c8877b6da62\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"88b62e428eb321f5\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"a8e3d758e42e0471\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"553881a5fda30fb3\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"f413f7d450644eb1\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"d01c68ae1ca19c30\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"0012aa459dfaa1be\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"34e1ad2f0fccdb0f\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"65594e4b113d34c2\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"9902f4f86344bc8d\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b1bbce809410aa5b\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"300dce94bdd4fee7\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"3f7a3339a5cdbc2f\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"39456ea2ed55ee49\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"acd69bbb3a3dfa6d\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"c8b3f871aafc859a\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"9ffa534d3ba61532\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"675594354ae3bcbc\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"652ecee0216ce93a\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"41be7f0be0556cd5\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"f120aaa75f568cea\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"6fd68eeeed51e11a\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"7244d3a44746d42f\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"2a1a82071537d5e6\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"5bfd61ef598ae895\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"1222a630ec2f1f73\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"2c5bda00b47b0296\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"35f3ff84dccfd37d\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"e74093e71d5afead\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"fe39aa4c3f25961d\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"640b95183d88a9ca\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"f72629e4a1af1b5c\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"957bb0edc95c0d67\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"8b78ce8bf1beb70a\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"36c6f41065835b92\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"1e8a931447dc9f5a\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"bda32dd87a24de58\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"63d76588d5a51247\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"14f2ac37c104bdbe\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"b344a62385b32265\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"4f3a545eea933fa6\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"3a513ee796fbd270\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"41ee382dc45e4ec6\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"83bef8a65a3cf216\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"ff700fdd50641948\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"361f8bd9caf82f44\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"d1805e919fb88e10\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"f5b02c6081d1167a\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"497364d215a0d13e\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"025d9f3ed283120d\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"60fa875c15fd65b9\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"d40bdad0d71b0f9d\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"e641f4dae5992eea\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"f33106643164a5cc\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"17e6dccd7f9989bb\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"0d96f5a3989414c2\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"2cd3c91c580a5221\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"01cd7acb68c1dbfb\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"b22c7f59f34e5594\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"b9ae022a899c61f1\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"a4b5dcdbe78d4c1e\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"dc1c39704d05c0f3\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"41e7ee26cba9f3ca\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"93bce28c0ae76937\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"46d0b1d0c747238a\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"500da5283ee7ad00\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"92d8822c5ebf7d0e\",\"/knowledge-medium/src/plugins/geo/index.js\":\"01491c0c82cf0c33\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"6d1a504775407781\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"659b8041bb70e98f\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"ee103775df8ae2b4\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"a1336425b17de369\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"b082442e3509fe85\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"a991f2530d495198\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"3d59bbdb1cc6e124\",\"/knowledge-medium/src/plugins/geo/query.js\":\"23a7a1d77efb359d\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"c05349453eb98fa7\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"fc134bd08a0399ee\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"211d3ac1cf78e2f0\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"7c4f8658c4d57c21\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f4da6ea0d7b966ce\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"3565a29e76d8f009\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"f0d2634b08d4639e\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"4807e5402bc2ea8c\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"7b16e8ef4a250dba\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"0924bc39b4fdfe8c\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"5fea74200d0b7fd9\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"d009227ac9a3a4a2\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"d44904a505453edd\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"b516528cac244707\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"26a1209e272fcdba\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"8363a2426667a52b\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"a4b9fc6a6e5f8e26\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"ee4690d28f5bda5d\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"6477361ab6fdf013\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"9e2db34f1ce9cdff\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"af72937b8a617a89\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"57659aad6cafecc8\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"f5b63facad4c93f4\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"6364837fcfdc04ed\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"c6ebb61439d93b01\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"da1e9e66af8ee329\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"ebe5d22aa9554b82\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"c78377bce2dac1df\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"de1276eabfaf5a36\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"38a596f9c966accf\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"98194243b1ea4bc6\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"c668680f23b4d1aa\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"50d96a971b0abc4d\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"f6dee0f481ae7a1f\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"c2f71f7cccc0a422\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"91e6f3a06f213b81\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"ae0d12621744d7d0\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"5eade63a8396d28b\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"73973cbac7a0c068\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"c9055f333193a3f1\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"98fcb01ab013cda6\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"51f8b040801516d8\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"1c07ff6f8e64f33e\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"bdeb747a2003f92e\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"fe16f6e92c9bb5c1\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"67667a0886d6ac9d\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"d6542476c6011f50\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"9c3e91c5c65cd74f\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"ed92de1b7786f2bf\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"334cdccf8d992e24\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"db996a5c56848928\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"0a45f3bf4c3f1ce8\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"c1ca838008b74992\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"65f6f8465d616759\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"07ea243fc8fdfbd3\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"331cd6a10a5fa2b2\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"ee5cc298b35decf7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"8a45df82dc5caeb8\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"199692e291b9717a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"12c8580640f1ec33\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"d229939ec4d005c7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"1edb189fd788225c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"f1cb78976ef6a39d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"6d6ff5f0f1d31bbe\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"82be123aa87f1575\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"1a5d445cd40e55d8\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"1e85c088ca0f822b\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"f25c76123ec74cd5\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"03805bedbb740d2e\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"b33f626484aac1e8\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"4372ef3fe18a70a0\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"b3af1a2db7f3a217\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"3be94921113de84b\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"571f6841d4cdbfaa\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"0c45c9549da84c74\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"33a1325713ff2ce9\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"347af80d76741523\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"f86442951e164f59\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"17d1cbb53209ad1e\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"a5bcc72b975d9478\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"543e18bf916c826a\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"bbc2b2dbd90cd3cc\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"59117e712b0970fb\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"f7abd4c1c7f217df\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"37ab94f2c33f8741\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"1502b3925ca1b20b\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"b42cebf6e28821de\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"2a1c6e7c61ed09d2\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"a158005a767ecde1\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"6dfe0894f86454ce\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"a7ce37770d5d83dd\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"1e82770c71630a13\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"c9fa19267a1c92fb\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"b0ed67b7ebf64808\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"7b33b2b42301cbce\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"ea347b06ddd88b1f\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"7048d115988d5ef8\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"34d6734ae97ffa2a\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"62bd31a8b21038c7\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"693300ff79ec8cac\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"5874e5f0e9cc5574\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"d7d492c4face38fb\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"24d6f6c64acf01dd\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"6e37e863b89d2d75\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"551ae3dd10dc0ab5\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"945337b4ea411289\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"c81fcfb119f3ff7b\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"1a1be19c96abd4cd\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e29e7946ea8493f0\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"80ddce3cacee07f1\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"669172de16a6e6d0\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"a3761d283291e0af\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"83b5fb657bd301ce\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"1fcbfae80909a9dc\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"da516690d77557df\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"02054123e93ac07c\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"67da236e16b8aaae\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"4e106669ff6eeec3\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"3fd4d7c434be981f\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"42cc26b03ccd2b51\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"f106d6c626d3a097\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"c0358aa2a39d2d1b\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"eb59c3d216cf6443\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"0522028a90f550a3\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"5759facce69c4312\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"79faf10ff300c79e\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"dc2ed378dac5750d\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"fa747b0ebeee1d6e\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"7f8bbff42c387965\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"549e2ef989c846da\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"fa94d369ecaa0dc8\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2486da6f40c7032b\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"80c0284b14843ebf\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"8becea34717642af\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"7f92af8cf3ec2072\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"3523ace91356b3df\",\"/knowledge-medium/src/plugins/recents/index.js\":\"7a7d8b463bd47acf\",\"/knowledge-medium/src/plugins/recents/target.js\":\"2f544686b3096fc3\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"76b5bd6eec68d18e\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"ba0bc579382b770c\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"e687ccde2ff9908f\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"5d3cb0ce3b588417\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"d4b13c94727d756c\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"e390921f0f650a8d\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"e45997056e933490\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"fe057f07661a53f3\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"599f8d3156448c44\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"7d81ef1623688f7a\",\"/knowledge-medium/src/plugins/references/index.js\":\"6aed10d591555940\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"a4a24ef8d3daa624\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"0b47b55fa1ba0303\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"06681f9904e47250\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"b02ec86d79655df7\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"298d4bd81b4cb6e3\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"43c312c462eea241\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"bb19cbbd4ed73352\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"acfef169a9270a3e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"fa76987fb5690240\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"9b14054798cbdf73\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"8bd93fce54f12f69\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"9d215fadeb052180\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"8c3314078ec6859c\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"b7e5ea72e4039ddd\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"34ad2b9373b8932f\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"555713e003c15185\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"73663fbd8b9f5143\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"3d7dff165cb3e5e7\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"4a5e19dac15ac3d1\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"b19a5084a6800768\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"37f21a2b6290e32d\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"50ba1eaf7b1d992e\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"d07678bcee3efa32\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"97fc9643f0b959eb\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"6aae4cdf9dd9cefc\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"234d0149acd34bdc\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"3f05d9a9eea315c5\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"d819fbc2006ac374\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"24d6e87b2dcf3fc9\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"9f4c627576917bc1\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"1f49ea038c72faed\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"6102f042fe95af45\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"a2817bb9c0d47109\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"a6ab9f1226fdd2bc\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"495ba83a635ec4d7\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"899609ea5498560a\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"5f8109670ec34cbe\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"9921ed1d35e0b4a9\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"ada00592a96a6744\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"6165ec21ee416c0b\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"c6a192a3b68b9c16\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"19dcc738b78d6542\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"d5dc86bf5d1e10fd\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"33ba90ad1f3a7f20\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"ab4e4af05776a4f9\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"de824643307a75bb\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"f20cea6d5cf48f71\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"bbc4e47dd7c5aacc\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"8fd0f25f12f6f1a2\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"172263d7cfd3ba53\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"6daf13a6b7fdf3f6\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"ca1f7dd6aec0f49d\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"33bea5827a0f7ce0\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"cb0dc0e3695bf3b3\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"0944a823b8463550\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"6ff251ede09d13b4\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"f558cb31d365c10e\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"d656258e59afc4aa\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"441a2c6ada6fd6fd\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"8b52472fa25a2682\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"0acd5b25f0e0cedd\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"e249702519504142\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"7af38f802d03a6b1\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"7b3fa7bffe42d28c\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"07b89b13daff6ad3\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"e00a873cc5a06e26\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"9487b40e068c4254\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"12de888f6debccec\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"73734c94191fa090\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"cf9be0a7152ed767\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"ff3900109695d87b\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"6a352cbcd3f476a9\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"8d331207fdf3ccdc\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9509ca6cf1611a5a\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"03cbce61e20d42f3\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"6d1d4b4a9e982e35\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"d8d955093d87b2b4\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"3fba47ca5426d2b9\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"306a62640289fb1d\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"b73f2c8d06435458\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"80e2e6d79d7d2101\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"123cd9557a382645\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"9d64b4f11b6dedba\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"c7d5895fe7000796\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"2585523b9c21714c\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"9769464bd04c1288\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"e42dcf3c976f2970\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"b171e6525a3ac64d\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"63951aed6eaf880d\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"f05d6f791d57efd5\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"4de37664e83cd991\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"b4f1e61011b4cccb\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"5e0799cdd6b4ff69\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"842f99627b04547e\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"f3c093947830585c\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"8c576e16b543986f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"5c5b37b6133647fd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"ba191c84759835f2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"6cb74bab0c06a1b1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"46d5141823657b1d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"e811eb9e034c5b5f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"032e45af3f836e60\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ec1945a5f270247a\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"9170fe7dac7a8b61\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"df6402d78191a6b3\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"cf7737f7e7f13d4b\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"c7063b93e5fe9584\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f2023e692a0c9856\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"eff557cf6ed68764\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"c2ef8fa2d2d913d7\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"1b86d774c4262a98\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"e53d352f250ed5df\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"12658a8918b4e721\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"19378aba51f2efd0\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"14b079417894c878\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d6fb13dd072c4563\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"ecf40f01af00889e\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"0e6dc81b569fa0b5\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"a1ebac470227b2d4\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"122ca7fe8c39bd3f\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"247c80e0a4ad8481\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"c4ae33f1f38b4ea1\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"672bdb02d07b2abe\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"d955b8718f9a1ef2\",\"/knowledge-medium/src/plugins/tables/index.js\":\"3ea63cb328b9ec40\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"c435b9ee4c0606f6\",\"/knowledge-medium/src/plugins/tables/model.js\":\"f4142f403e8ce6f8\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"c43b4789c08d6fb4\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"7875cd05f207fe1d\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"7a9ba9675b222c0f\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"86c76f583f2459c2\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"2761465927a0493a\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"cc200275f609ca93\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"758c16f92e022d22\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"4f2aa17aafa622b4\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"dc3fcb00ca139a75\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"3b05ed57e91b74d0\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"f280256dd265f5d1\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"906868d8c8da1c3f\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"4f0e0c3aafa0cc86\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"97fe453dfe953ffe\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"87606a8b177033fd\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"08fbbfab8db3c62c\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"0c4a024115305b0c\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"26787a8c456d9c4f\",\"/knowledge-medium/src/plugins/todo/index.js\":\"c4639640debe0bff\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"67b452b732f5e52a\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"fbc4e6d11b64218c\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"1d6cc28741512d8c\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"2eaddf1cc318931e\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"881103310bb0a1fc\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"1b1450c89d0cfde1\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"2d6cb81e8ef4fdc9\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"8bc0c3adead11293\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"d13479d46ea2f5a6\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"b4bc42ae88088867\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"b03a30eee59999da\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"7229fd58843f1190\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"8d112c606f523298\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"737de194392fd159\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"304e767ef3aff875\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"e6c16fa19809c5ac\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"fc33845a1fbe22cf\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"dbe2dec0b8939c77\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"300cc381fd614b58\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"fbd191e78f9e9763\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"54b5ee056026ef80\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"bab552764a286f89\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"6079994a7fc9973a\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"33a0aceabb952a12\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"9f56f1655c3a7d52\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"9b271d7a3fd70bb7\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"7252df1aa6b72928\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"233bb39327782370\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"0b96666f84586a72\",\"/knowledge-medium/src/registerServiceWorker.js\":\"928db90e987b9e2f\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"6fb4c89445b9c53e\",\"/knowledge-medium/src/services/accountSession.js\":\"119133ebc84c2da6\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"bae2d30321b0da45\",\"/knowledge-medium/src/services/authStorage.js\":\"d619af11c8f3e2b8\",\"/knowledge-medium/src/services/powersync.js\":\"a6de1b89fc0cc813\",\"/knowledge-medium/src/services/supabase.js\":\"555677fe5243e282\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"84f12b93c5a150c7\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"72f8d947a0e4a771\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"8a41e38c13723b4f\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"e638062a1a19a883\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"f17a7e18a8979e27\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"050e2a1a8dd2123e\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"c631ed0b6e263258\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"f80016fdd1a7cf43\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"bbe17e083fd6633c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"8a28550977db3954\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"b2ef9fd3948c1500\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"1f5c0ee6b234d5d6\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"c3aa4d914f5ad572\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"9aff43020ba599e3\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"4f965d0d523b5c26\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"a75f3e072cb30d6a\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"ee4e1192c3f007d0\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b47a2510a50acac1\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"f3aa329d7fcf81a4\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"5aee4f9a9968a6c3\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"21488c1d0c704969\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"800240a21b2f6772\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"14eb9b54e08721f9\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"2f7c13c7c6cc42c3\",\"/knowledge-medium/src/shortcuts/types.js\":\"3b60bcd2c4e64236\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"a3cde4c0605a7f6b\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d3d5240bdcce39d1\",\"/knowledge-medium/src/shortcuts/utils.js\":\"2dcbedbca5630ccb\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"c0ceec4ed0b0db77\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"4073135bfc10035c\",\"/knowledge-medium/src/sync/byteTransform.js\":\"96d9ec4546435d2e\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"02164114a774b3ea\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"b478ea0f584c21ee\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"214b5ce92c0c0eaf\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"34c0919cc9cb4717\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"1fc64ecb5a1a51bb\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"07f9fe43f7ed13b4\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"6aa7dae72bfed62f\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"db6c8a36aeaf5a87\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"fadb763a5218ea7b\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"5ae7e4a61e8fa779\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"d1dd62456b37b17d\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"e08c9f03f19008aa\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"6f590abb6d6738f3\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"9197c2d97cf72929\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"6af9fdd5af3bb196\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"8c6722bc0ebb4e36\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"5136556c4c126125\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"1073a4fb596cfdb5\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"7ad6a2e29c809aeb\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"9cc4c5b1f6004757\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"c4c93c9f6d5b4750\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"cd91ca6e47ac0f73\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"13490b4c8461184a\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"fd666c27cf945775\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"4e63505a596788f4\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"dfa0af4ae7fca081\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"988d251511a59101\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"ca11200968fb6322\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"53cb814684c636a8\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"1f86a1d2883dab67\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"8dd378b2846163d1\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"ee00c77019d2ef34\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"92b8568f4cc05050\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"e200013d3575a01c\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"d47b9e8f47c14d9a\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"696b7cf7bbbcf1a4\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"4e7de61b76042655\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"5fa272eba6510da2\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"e3f5ef7a4331fb97\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"d014aa5a091c3058\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"b35cfdeb46fd6f25\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"b1d5e06d2d9bce12\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"ff9bb7fbfc825c50\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"ceeb32631081f4f2\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"beccd87fdecc416b\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"f41e71ecb9749a63\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"5b5b8bb7dc0bdf1b\",\"/knowledge-medium/src/sync/transform.js\":\"89daebc870bef035\",\"/knowledge-medium/src/themeBootDefaults.js\":\"06811f3267787d22\",\"/knowledge-medium/src/types.js\":\"84ce008580e201fc\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"c8d25b5c7a5c0218\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"7bfe53ab144bc62b\",\"/knowledge-medium/src/utils/array.js\":\"fae186d991d501ed\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"f18e89bf9782c37d\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"ebe42bcb38b70252\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"ea159f34065f2754\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"f1084599dbf7c99d\",\"/knowledge-medium/src/utils/callbackSet.js\":\"ee49739b53582d4e\",\"/knowledge-medium/src/utils/clientId.js\":\"f5c8ba7ddf96ef11\",\"/knowledge-medium/src/utils/codemirror.js\":\"fcfd23da58b46274\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"4a6b330df2a7087b\",\"/knowledge-medium/src/utils/copy.js\":\"3101dcbccc4992e2\",\"/knowledge-medium/src/utils/crc32.js\":\"f90f6c80ed23706c\",\"/knowledge-medium/src/utils/dailyPage.js\":\"39611cd7ef4f1b44\",\"/knowledge-medium/src/utils/dbForensics.js\":\"3f62626f22f9ee29\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"0527a875e2fd9a17\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"69e892f7978921e2\",\"/knowledge-medium/src/utils/dialogs.js\":\"46520cc55008a713\",\"/knowledge-medium/src/utils/dom.js\":\"fd44ff7ecf52368f\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"5e1f96a5c64e1687\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"bbe30f64eab7be5d\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"a4fb724968ddd835\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"b81c26c459c09a38\",\"/knowledge-medium/src/utils/flipSlide.js\":\"f554c5f55c2f0232\",\"/knowledge-medium/src/utils/fnv1a.js\":\"44a8d2a4a187429b\",\"/knowledge-medium/src/utils/formatBytes.js\":\"a674530d99d62c53\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"e29875d22ae18169\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"1597237ea55d0ee4\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"b1a7a8ff168eeb1a\",\"/knowledge-medium/src/utils/importFile.js\":\"2b15449debebff6a\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"154c9940f1e6a587\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"9da57b15d977b1a8\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"9c09405a6e5a4b5c\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"70a5a221e239ca1a\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"c2047ff8e121a37b\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"017593da862a5f80\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"a9cdc1c5897a7162\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"0ff3edd86f3c0000\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"2b8725abc9e7e09d\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"0144fa1800e4b730\",\"/knowledge-medium/src/utils/markdownParser.js\":\"a9e716a7521a2c12\",\"/knowledge-medium/src/utils/memoize.js\":\"9d3d41cec4d832ed\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"4292f466f818deb3\",\"/knowledge-medium/src/utils/nameList.js\":\"116a281e4e4b0d03\",\"/knowledge-medium/src/utils/navigation.js\":\"4705f34c49b9809e\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"08997f344a8686f7\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"bb0a58bd201ccc39\",\"/knowledge-medium/src/utils/panelClearance.js\":\"061f7409077fd09f\",\"/knowledge-medium/src/utils/panelHistory.js\":\"43df3d3ebdbe7ae3\",\"/knowledge-medium/src/utils/panelLanes.js\":\"41929e22a8f2f895\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"1b1de56e0340d913\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"1da3f0a6c4bdbba1\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"9f1197d1394b0043\",\"/knowledge-medium/src/utils/platform.js\":\"5431d7a53b9dc62c\",\"/knowledge-medium/src/utils/pluralize.js\":\"60d40af7eadc09fe\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"17309258c60e0749\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"a39d866f1c10b243\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"361dba1445f71a40\",\"/knowledge-medium/src/utils/react.js\":\"b6046e07c108ab21\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"c0dcdf274d7c8206\",\"/knowledge-medium/src/utils/relativeDate.js\":\"01d2f74cad734635\",\"/knowledge-medium/src/utils/relativeTime.js\":\"de77cea6edde6e35\",\"/knowledge-medium/src/utils/renderScope.js\":\"5b627051c5017a0c\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b840348fcec4f940\",\"/knowledge-medium/src/utils/routing.js\":\"e2b983621f757ef9\",\"/knowledge-medium/src/utils/safeMode.js\":\"550098ce5bcbf4ba\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"46fde021a82d4f78\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"4bd9b7b7ab72b468\",\"/knowledge-medium/src/utils/selection.js\":\"2e2aafa062285b2c\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"6812936c03d6a82a\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"37bc38a61b67d9a3\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"1201c6de9f30a1a3\",\"/knowledge-medium/src/utils/state.js\":\"93767f06b85371ec\",\"/knowledge-medium/src/utils/string.js\":\"bd0ed02d5552900e\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"e0319e6b57c828cd\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"7a0a5bbfe84ecd73\",\"/knowledge-medium/src/utils/toast.js\":\"e7501f84e2282dcf\",\"/knowledge-medium/src/utils/toggleStore.js\":\"dd399f398d5b1442\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"dc31f3bbd50157b7\",\"/knowledge-medium/src/utils/userActivity.js\":\"8876fbac6e079b3e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"1d52121e41066a4e\",\"/knowledge-medium/src/utils/viewport.js\":\"efc21f85fc5c1368\",\"/knowledge-medium/src/utils/webLock.js\":\"f563d9afbf27cbfe\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"4531cbf51aa86e53\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"0823a84065b545ed\",\"/knowledge-medium/src/utils/zipArchive.js\":\"b77c47f2f0872048\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"b41e0ba5785c28f2\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"512aa01c595f12c1\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"ef4012a00f1c0f76\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"140deda141d4016c\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"1fbdc0e30a785b72\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"a82a5e12d0ca0261\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"39e865e026d2995e\",\"/knowledge-medium/src/vendor/react-dom.js\":\"cae08397fefa244e\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"23651f7e92b043e1\",\"/knowledge-medium/src/vendor/react.js\":\"1a68a0b4739cc426\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

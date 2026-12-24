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
		buildId: "d9938fd24867-1ca20019",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"2f2b7fee0fcc4c5c\",\"/knowledge-medium/index.html\":\"2f2b7fee0fcc4c5c\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"a58bda12f5404960\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-k13A6c2Z.js\":\"61ab27a3520223bd\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"473f15cf5a928f0b\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CGnYjRoE.js\":\"8ed5f87892d2b0c7\",\"/knowledge-medium/chunks/FacadeVFS-BO_9Qjqu.js\":\"e155a1dabd1be5ae\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DH9mPMh0.js\":\"5757d2fe01020324\",\"/knowledge-medium/chunks/MemoryVFS-DMODmb-c.js\":\"d571c18aefc708a0\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Bbny8qxZ.js\":\"d60bdbc79840f153\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-I4tNZn-2.js\":\"ad66b760c6b84af1\",\"/knowledge-medium/chunks/Preview-CT5qh996.js\":\"2deab2765e92521d\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-sbs4Q_zZ.js\":\"5b7d2b2c5edfd381\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-B-9LPrPP.js\":\"133f10350a973989\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-cfJgHhGY.js\":\"e6e30a4036fe0439\",\"/knowledge-medium/chunks/freezeExtensionImports-Clqxr-Iq.js\":\"f40e99ad71102ddd\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BFllqZYt.js\":\"05dcde188845f936\",\"/knowledge-medium/chunks/react-BLoccQ2D.js\":\"e8504a8145deac20\",\"/knowledge-medium/chunks/react-BWiEQVAa.js\":\"f47829cefa2b5593\",\"/knowledge-medium/chunks/react-Bq4dia5u.js\":\"fd0e14ab57b2790f\",\"/knowledge-medium/chunks/react-BrEIJD-3.js\":\"d498006b089419c6\",\"/knowledge-medium/chunks/react-CSaPdE8o.js\":\"bfa06c13ce59db51\",\"/knowledge-medium/chunks/react-YKHtHECw.js\":\"0be1115527bcc344\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-dO7M3oEg.js\":\"d1abb85593bccc94\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BhWto9af.js\":\"022fa41639fc9b7f\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BsRH06sb.js\":\"490fb8c8c0f78c4a\",\"/knowledge-medium/chunks/react-nBChiBZS.js\":\"a510c46731696d56\",\"/knowledge-medium/chunks/server.browser-CFpCfYrS.js\":\"92039b5c95c54013\",\"/knowledge-medium/chunks/textarea-DNkermTe.js\":\"89970d0afcea2e3d\",\"/knowledge-medium/chunks/ui-DnV3hY_Q.js\":\"cd1260892cfafcbb\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"6ed8b50ca6eb0acb\",\"/knowledge-medium/src/appUpdate.js\":\"6e2c9418924c2d34\",\"/knowledge-medium/src/appVersion.js\":\"a414d3572951dbe1\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"a090e79ce5cc4245\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"8aaa88ff1d9a62ac\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"86314215b11d661a\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"3950331093be1d4c\",\"/knowledge-medium/src/components/BlockComponent.js\":\"c29f3363bb883d40\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"cf5e5955aef4ba75\",\"/knowledge-medium/src/components/BlockEditor.js\":\"9f8c8f0e37d9dcbc\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"bf0b59226f25e8ed\",\"/knowledge-medium/src/components/BlockProperties.js\":\"183f929212357000\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"e7efa6022ef3e609\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"0a4ea9886cf9c6ec\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"05728d519613e58d\",\"/knowledge-medium/src/components/DividerHandle.js\":\"3a0d2ec3f980d363\",\"/knowledge-medium/src/components/DraftEditor.js\":\"0fefe0df405613f5\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"a3e217aa10607627\",\"/knowledge-medium/src/components/GutterPill.js\":\"481ca7e77129edc3\",\"/knowledge-medium/src/components/Header.js\":\"11ab4aca8499fc47\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"629565f0e288f1a1\",\"/knowledge-medium/src/components/Login.js\":\"36abdeef8ae17097\",\"/knowledge-medium/src/components/SourceReview.js\":\"401d3cf996d00c44\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"f85e87ffe9066d5b\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"89244730129a87d2\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"f6ac36519edcc136\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"9f16b251fcf117e8\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"db5d908c344714ea\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f01b48f1364f3b2b\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"382235301798f198\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"fc8cba99e18d23c8\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"56ddc5ac8588dd8d\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"d3027fe976c6a193\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"7183e555bc3bf850\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"b87eb716dde3cf66\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"55eed2065350d868\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"b724aa60d56475eb\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"b4604471a87113e5\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"fc57aac941c873b0\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"dac5aeb623a284fc\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"2ac5f18a04beb63f\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"abff085ef95ce914\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"8fb4c78b19494f60\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"8a029f7991240df4\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"0a301928f0585726\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"e889aee01579b5ed\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6a34b35baf9204cd\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"17b4d219bbbf6f3c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"9e1d50c4a6d6ed26\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"410a8b6f98c81b63\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"f62e53dbcfeeca2c\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"cc634cfdb07714d5\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"70dd77ef057b3b4b\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"85b664e628fc0678\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"508603be21e9dfb0\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"460b82685939cfd9\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"119f2099fd88c4b1\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"01ded93d635832a5\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"bbafad9dea7c030b\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"e65def71ac4a3dce\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"a9e06f788bcdd91b\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"5385923416f952e5\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"81d244f3306f84c8\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"17bf9fbc57b39eb4\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"c47a364f27034984\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"7bcc50f82526d4af\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"e61fc39f5ca01c53\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"4bc3144249618187\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"9be2c294cc4e85b9\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"7bee275d2b0b7550\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"72d35e7ece75ebe9\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"af645579c50c7cf3\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"c689338535a2f009\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"aaf44abb07786459\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"53f09c64a94a2ceb\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"0ed23450b133266e\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"791ac11d1a04e8b0\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"979983fd5a537170\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"88604efd759f0e95\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"031c9e56cc8ff584\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"d7a5cef43f24c428\",\"/knowledge-medium/src/components/ui/button.js\":\"224bad69dba8cb7d\",\"/knowledge-medium/src/components/ui/card.js\":\"12e838dc2a7d35f8\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"4b2bcc54dad3efcb\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"f1f0e90b4d9cc5af\",\"/knowledge-medium/src/components/ui/command.js\":\"7259432cfaf5e700\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"ce40316bab4dcf6f\",\"/knowledge-medium/src/components/ui/dialog.js\":\"a8b720e96a92ff69\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"b983b94f6421597d\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"5cf6b231c0d4c888\",\"/knowledge-medium/src/components/ui/index.js\":\"dd98f035e7a00913\",\"/knowledge-medium/src/components/ui/input.js\":\"aa702ce626b813a1\",\"/knowledge-medium/src/components/ui/kbd.js\":\"bdc8d10f53f58859\",\"/knowledge-medium/src/components/ui/label.js\":\"7e9cf69007ee65c0\",\"/knowledge-medium/src/components/ui/textarea.js\":\"5cd1f10109236ad9\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"0479a382b2f19bb0\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"02faca2df6565501\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"6368091e1cb05e80\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"15bea6a498d95c98\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"135ecdef2533c9ea\",\"/knowledge-medium/src/components/util/error.js\":\"ad55f6ad3ea7543d\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"2b6f7f9774fa732d\",\"/knowledge-medium/src/components/util/suspense.js\":\"319393796b623de1\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"81f8229872377349\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"064d8c68ec93d03e\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"8ffecbc8b5c95df3\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"17cb5f5e5a758211\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"bc717387daafa4c5\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"1c86881666e74f46\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"1e1c6c6ed449a83c\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"8045c38fe0809c7f\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"9c0bdbd3afe8e9fe\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"e5d3dd2da6db2eac\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"7d81495cd697b973\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"d3e8c7f5a5ea6fc1\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"f7d129c6bcd35b41\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"8add396edff22b06\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"b72a235604e25c47\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"998002291b8649fe\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"c764f46506a1ecc4\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"9af29567ecbace7e\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"46f5d5a1450955ff\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"d8826c4aed659144\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"368013a29287fb91\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"ac073bbc100c6d1d\",\"/knowledge-medium/src/context/block.js\":\"d693983e09b0e3d3\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"c5a3c4fd5c8fa4ad\",\"/knowledge-medium/src/context/panelControls.js\":\"41adb16e7593bafd\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"ecab6e69e86d749d\",\"/knowledge-medium/src/context/repo.js\":\"657c95268d1cb76c\",\"/knowledge-medium/src/data/aliasClaim.js\":\"f83c9e211070b672\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ecf094f8ec9097cf\",\"/knowledge-medium/src/data/api/blockData.js\":\"bf3870d1346ca9a0\",\"/knowledge-medium/src/data/api/blockType.js\":\"f682714505684e84\",\"/knowledge-medium/src/data/api/changeScope.js\":\"8baffcf575939fd5\",\"/knowledge-medium/src/data/api/codecs.js\":\"68eee1aa172c1243\",\"/knowledge-medium/src/data/api/derivedData.js\":\"5d9b093e9bc08756\",\"/knowledge-medium/src/data/api/errors.js\":\"1387899c25d19f9c\",\"/knowledge-medium/src/data/api/events.js\":\"5c17eb03c0149238\",\"/knowledge-medium/src/data/api/handle.js\":\"2bfb7500852e3c1c\",\"/knowledge-medium/src/data/api/index.js\":\"b0e05d273b58d798\",\"/knowledge-medium/src/data/api/mutator.js\":\"c3af8e43d165e58d\",\"/knowledge-medium/src/data/api/processor.js\":\"6e0cb936b0deaacf\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"0ffb58f3b7596478\",\"/knowledge-medium/src/data/api/query.js\":\"cb624b77cc2e1d4c\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"096d4eae6fe8c81c\",\"/knowledge-medium/src/data/api/schema.js\":\"2bfb7500852e3c1c\",\"/knowledge-medium/src/data/api/tx.js\":\"2bfb7500852e3c1c\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"1dc49d8dcfd2aa4f\",\"/knowledge-medium/src/data/api/user.js\":\"75d1d17486f9a217\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"4f46c9e786e99cb2\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"884646f0ea786284\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"0a561b1fbfe82fdf\",\"/knowledge-medium/src/data/block.js\":\"733d58071238bef7\",\"/knowledge-medium/src/data/blockCache.js\":\"bb17733f07aaeca9\",\"/knowledge-medium/src/data/blockId.js\":\"44b03e232c736111\",\"/knowledge-medium/src/data/blockLiveness.js\":\"2c629224d77c97e7\",\"/knowledge-medium/src/data/blockMerge.js\":\"5b168b78f9f7d3a2\",\"/knowledge-medium/src/data/blockSchema.js\":\"a21d9d7561094c28\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"a3d755b9977dc533\",\"/knowledge-medium/src/data/blockTypes.js\":\"15663d35e47b3cd8\",\"/knowledge-medium/src/data/childrenView.js\":\"08d14b71cc95f0df\",\"/knowledge-medium/src/data/clientContext.js\":\"ae291ea8dd3e0f36\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"b0e5047c0cbbc181\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"d7bd6fd822050c7d\",\"/knowledge-medium/src/data/derivedIds.js\":\"e81ebc9b72dff626\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"69c3fee1ac4208f7\",\"/knowledge-medium/src/data/facetBridge.js\":\"ef285ee3f03db41a\",\"/knowledge-medium/src/data/facets.js\":\"42ee1bf63c5927c0\",\"/knowledge-medium/src/data/globalState.js\":\"53591794b21fa1f3\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"404464e0a11f9d66\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"ce67101bf471f7ec\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"ace63110c94371a3\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"0fa35ef52b6dac58\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"fe461d01b061ea18\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"b991214b01b5273c\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"8d01564a9e4db2e1\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"61a0ecb03d874fac\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"0ff4a888634a1222\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"81f70f2d926f010d\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"4efba6dc301dbabb\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"55f2d7f8d72f82bc\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"35e1dcfdce775263\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"3c8e9973309708bf\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"5ceb4bb1f9737b25\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"acfeed2a46bd377b\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"aca0039cd01aeb6e\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"57e582df04bb692d\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"93f070f037ecf5e9\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"2086bdf39ea5f67f\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"caef09e11556f2d0\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"d951714a3caa4f2f\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"6e788227c2332fea\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"eea22869438140f5\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"5c95ffeaac6942ca\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"c05772875869f4ea\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"0710b12479ad18e6\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"14c8a20a28399c1a\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"786ee2499477b324\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"0306fdcf1ffb4405\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"87b8e6820bdbdc63\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"a288b09a74ce82f5\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"1275f9fbcffd01d2\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"01e9aff153d54012\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"5dc4be920bcd954e\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"70b3304e31091967\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"9168f471d12013c2\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"1629d42fad2725ac\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"110e787fc67110b3\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"cc2830e9f1fa87da\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1fa3638977cd6ef9\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"4b80041c2dd1670d\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"214cec6ba37455f8\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"41126b9d5bd5d80e\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"0362616098538589\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"dc69b0825de6d950\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"d5c0b24d54df8a0d\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"0fa3189d74e75dd6\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"414ee1839c2ceeda\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"2a4f7bdd648c8825\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"dbf8233482efa3fa\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"49d547d17465f252\",\"/knowledge-medium/src/data/invalidation.js\":\"ec3b6bbe3b318795\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"f8749ef223ef62ef\",\"/knowledge-medium/src/data/kernelPage.js\":\"1b9e9d73368315b3\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"01062933073eeea6\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"2f6238b5b2701f7e\",\"/knowledge-medium/src/data/localDbStorage.js\":\"46192e34d60add64\",\"/knowledge-medium/src/data/localDbVfs.js\":\"b032468d08a858ad\",\"/knowledge-medium/src/data/localSchema.js\":\"8acd83327740ed89\",\"/knowledge-medium/src/data/maintenance.js\":\"12c70334d3e67297\",\"/knowledge-medium/src/data/mergeProperties.js\":\"327ed1f85df880ba\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"f967322044f6c3b6\",\"/knowledge-medium/src/data/migrationsPage.js\":\"5e56de8b20e9d47c\",\"/knowledge-medium/src/data/mutators.js\":\"c34cc7ceba3e9118\",\"/knowledge-medium/src/data/openEditorState.js\":\"ed01fdb1f7456710\",\"/knowledge-medium/src/data/orderKey.js\":\"d506df84f06cf2d1\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"68ee5a6548a2e719\",\"/knowledge-medium/src/data/outlineSurface.js\":\"6d22db7e9f04b1e6\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"9438ff78df9300be\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"073444f26280cf78\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"4154fef3a7095446\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"49a452cfabc1b4e6\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"2234be5fe37c5f48\",\"/knowledge-medium/src/data/properties.js\":\"15c852a502522cc0\",\"/knowledge-medium/src/data/propertiesPage.js\":\"6f920c249cc82cfd\",\"/knowledge-medium/src/data/propertyChildren.js\":\"79a7fe61790357e9\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"0b07bfd3a570a276\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"ad4cd25e6ccb84de\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"38eea4a216dd1054\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"10bde762fd1e8c3d\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"318e4cd32f6664fc\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"1704964288886581\",\"/knowledge-medium/src/data/propertySeeds.js\":\"c1c75aafbd9a2bea\",\"/knowledge-medium/src/data/recentsPage.js\":\"7cdc186fbb5df754\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"95723de2484526aa\",\"/knowledge-medium/src/data/referenceBlock.js\":\"fbbbc23ee6d9cb17\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"6b2d8212a3f50876\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"bfcd08e988cbcd98\",\"/knowledge-medium/src/data/repo.js\":\"649a8887b3e41968\",\"/knowledge-medium/src/data/repoProvider.js\":\"688243caf31db0f9\",\"/knowledge-medium/src/data/rowProperty.js\":\"29498b3c8eb0d12d\",\"/knowledge-medium/src/data/searchFilter.js\":\"41f1aa58c5453a5b\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"9dbe947057fd3ae9\",\"/knowledge-medium/src/data/stateBlocks.js\":\"c561103c4061b767\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"e14896ed738ffcb1\",\"/knowledge-medium/src/data/structuralInsert.js\":\"052cc67fd1e6195e\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"ffd12dd0686ceb40\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"6479996158526b0b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"215d1830ad04337b\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"ab11aa4362bd7217\",\"/knowledge-medium/src/data/targets.js\":\"f19cba6976ad9298\",\"/knowledge-medium/src/data/typeColors.js\":\"2851e2fcc388e603\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"4f410d4cd8ad589b\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"cab1e59ec13fa562\",\"/knowledge-medium/src/data/typeExtraction.js\":\"143dc15a967f18ed\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"c20d1f299dba106c\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"5ce7acca45274341\",\"/knowledge-medium/src/data/typeSeeds.js\":\"53606a46e1acfcf1\",\"/knowledge-medium/src/data/typeTagger.js\":\"8f28cb453ba7b98c\",\"/knowledge-medium/src/data/typedRecords.js\":\"a276df00ba7b3cf8\",\"/knowledge-medium/src/data/typesPage.js\":\"c7ebc34c3cf12494\",\"/knowledge-medium/src/data/userPrefs.js\":\"2527773b3b450101\",\"/knowledge-medium/src/data/userSchemasService.js\":\"79943fdb378f0775\",\"/knowledge-medium/src/data/userTypesService.js\":\"71e56f193937ac81\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"3b0d83a37d764212\",\"/knowledge-medium/src/data/visibleChildren.js\":\"75f4eaebf0ac8f98\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"106d177f7a98a199\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"d98a6a5108216fff\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"1938db0b11b12225\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"b2aa51e21c443b34\",\"/knowledge-medium/src/data/workspaces.js\":\"8dfe8ffee9cdee79\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"49ead7bc4b45e761\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"8de5e53441315d77\",\"/knowledge-medium/src/editor/atTrigger.js\":\"a43d0c1805bc0296\",\"/knowledge-medium/src/editor/autocomplete.js\":\"d1e8d74fee5cf24a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"831214a151ed71e4\",\"/knowledge-medium/src/editor/contentFlush.js\":\"c91aa89b392df251\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"f85b1e14e6b701bc\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"3c40277d3fa4226d\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"1192f2a17e9ced54\",\"/knowledge-medium/src/editor/insertImage.js\":\"5bf4cbb7297ec9ca\",\"/knowledge-medium/src/editor/openReference.js\":\"d72cc53a5aa443d0\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"015ff3f484d4d292\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"e3fa060cc2aa7fe0\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"8b85a3c9f595791b\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"a57a71bf08bafdd9\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"ca801abf07b2f488\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"fe96acd998cfdb53\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"8778e2eb4436cc9c\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"1c7864518ae271e8\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"08d0b4b1d4f344eb\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"6e24cf1c718d362a\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"74a4aac6d1ce2319\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"b720b502bd89cf3c\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"1a6fc50990c020b4\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"3a5387eea38374af\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"f15b46a3d1e6bf1c\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"5ae3518ab26c93f7\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"3633c237bb4cb7c8\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"ca3f80b150b81173\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"eba72beeb5688236\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"03459255832e076e\",\"/knowledge-medium/src/extensions/core.js\":\"f1a26ab6dea4626d\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"d8f892dc034d3878\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"d5cdb69c3c2ddf9b\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"866bc4224c1b2024\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"f00da256494ded85\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"b2e8d03b016b189a\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"7356a7064e1186be\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"faeb6b80951750d5\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"745853fb52af64b2\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"f63d4f051ac899e4\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"9e657c8b0053bc09\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"37eb62decf84b0af\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"43f38260fb7d6f94\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"79283ea69ae338c0\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"563e85fb12fd0a92\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"965690443e27ed7d\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"0bbcf5f9f5d75555\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"9cb0141c35315acd\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"f88e829fa36cffcd\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"57a802afb003e5af\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"3e6253c7fc00843c\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"36a6120965998975\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"a09fb57ce2dfc6db\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"0696266e8f5dfd17\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"6dbd533f49a5fe47\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"620f3d5437d0fd5f\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"dd359387ebe7070f\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"205bc7de421b4781\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"223fa6c807d7a2f6\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"a498dfc99bd52f05\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"acc6179b37e65b3e\",\"/knowledge-medium/src/facets/facet.js\":\"b2bb21f76761ad83\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"e11b2e725394e44c\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"6ceff3199da6044c\",\"/knowledge-medium/src/facets/togglable.js\":\"f12b1da805cc2254\",\"/knowledge-medium/src/facets/variantFacet.js\":\"648d4cf953d35565\",\"/knowledge-medium/src/facets/verbFacet.js\":\"08ac42800877a721\",\"/knowledge-medium/src/hooks/block.js\":\"5432918855f42d95\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"9639c5a886236465\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"62d530d43ac9b498\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"978f8d1d3ddd3358\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"a1c30f4faeedc8f8\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"c5ba6bed37c11556\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"aa714fdb3e3f929b\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"b684f2d97e3a0ec9\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"95f3257e461c8bde\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"700949c8667f7751\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"febd2dfbad2f6a3c\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"febdf058cc88b92c\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"7bf74cd405be006c\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"42bc311395a373e1\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"acc0b988040aae47\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"be305dc47d65f60f\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"992086e57511d206\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"12cd0063945d2150\",\"/knowledge-medium/src/lib/utils.js\":\"3fa5f1f143a1bdac\",\"/knowledge-medium/src/main.js\":\"04d73a18028a6eca\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"69427a53275ef040\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"6c6c92d88688000b\",\"/knowledge-medium/src/markdown/context.js\":\"8b9b5b7ee65bbdbe\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"2daf8094b1b8297c\",\"/knowledge-medium/src/markdown/extensions.js\":\"3eeddeba35698c20\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"0423c6c9a477161c\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"bc1b5d3e609fd0d4\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"29e310f88faf029b\",\"/knowledge-medium/src/minimal-editor.js\":\"ed290bb5467fa5ca\",\"/knowledge-medium/src/paste/armedCut.js\":\"89cfaf9a24bc92a6\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"1f467f2bcab9bdfc\",\"/knowledge-medium/src/paste/clipboard.js\":\"04d0f00438e67e2e\",\"/knowledge-medium/src/paste/decision.js\":\"45f06e1cc28e051a\",\"/knowledge-medium/src/paste/operations.js\":\"2881bf0d41092feb\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"7d4abe5a339283b2\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"f947f8fa2f7a72f0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"241f5c9b79e7063a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"b0e3dfbcad216853\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"1ce41207949cf838\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"fb30bd813dd4c276\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"2822623cfe82d2f0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"eca05144b48d572a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"e913355cdedee778\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1a09b663ce9aa976\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"269c382cbca6360c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"81c21f27efa121b7\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6a121343eb543cb6\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"9df0b7d7ef778ee0\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"3ba72860f2a8bc95\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"d78163b21272d859\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"576035b258f55e3d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"4ca1d6e6025c9f17\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"1ebb4b1cfc562f50\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"77dfc739db565e84\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"01326bee58cc81f8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"0953038362dc0335\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"70743bb9ad621bf3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"b3833ebf29f676a8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"1d0cda56c53ce1ab\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"ba1261528ef76e9d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"2e7c9756fc1761d6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b8c60618a4ddaae2\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"e4b0e68215f8d1c6\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"706e657a2fe22983\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"9e70e0f428be7538\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"9c4084e3976bcae0\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"abdaf55d465a1fc3\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"f883876dbc0807cc\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"fea3c7dc664cf3c6\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"8dd44c089e604c50\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"077944db1e2efcd5\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"a141904283ca7fe8\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"38d5fcd6897e6296\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"cf0e91a2d8218f44\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"8715f382cd9cd199\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"9e8fa07048b14db3\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"1552d1b4e9de1604\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"c73a5ec45d91fbe9\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"b73af3a502b940fd\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"1b3420aa64d97194\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"38dbbef38c98faa2\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"6b35b70afac229ba\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"5a11d802c47c07e1\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"0d5bed97d306f993\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"6023e66a2a0db04d\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"4ea94aea1554967b\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"c537ebca587b7065\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"790e7ab030d79584\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"2eccb372ace2702a\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"aa72306c7338d7b8\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"69d1d6a1094f946c\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"cec9a7ffe487138b\",\"/knowledge-medium/src/plugins/alias/index.js\":\"1b4b754ebde4223d\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"34bb059a1eda353c\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"d2d36d763776e323\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"f76dc10c967bced5\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"26ee5c7eb5ad3314\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"795c1f85d2cece6e\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"cd0f23596e35fdce\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"4525d2fae6e00f85\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"2804c924a4a553c7\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"17c7ffdea1959a98\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"dd0563ee13aed257\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"43a2303831a1ba87\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"56b2c73e8f839903\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"f5187414615dcd25\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"6fe6d22e90cfc9ce\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"5885573efdec9832\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"1157548f5148d7a3\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"1df4d1f232a532c1\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"6e3820e35c40adac\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"fca8bbf4c12dad5c\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"bf91f4740e3739b0\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"91016d6502116feb\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"0560f3e0bb6f8ee5\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"79e49598ad1f5e5e\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"8538e0a92b89fb32\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"4b916e588afd5ed2\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"923a4590f73012ab\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"25bfdb8962ac1214\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"982be6fc4f7b3379\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"b3834e07b20ff677\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"299d3a3541c71c5a\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"7b1e54e9e6cbcfe3\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"ed74fc11f7eed878\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"0e24cce7f54f23d4\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"d91e86cf6fe2cb92\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"615ff070a75a0adc\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"606b7124ee466f6c\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"760ac9aa521d5873\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"6a0233cd211ad4b9\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"dedaa0eddd6a7e9e\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"ad2c989c9ac51c06\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"d71542319a76845f\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"fcd3bdf5de4c9a12\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"225d0b5ede77ef88\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"9cf955e67351b38f\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"ffdc99ff377120d9\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"2fea6866d86f2519\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"4ce3d9efe15c7bec\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"4979c8faef0e24d4\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"68e216139930f9f9\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"f4f52e42746e2597\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"640274418a41412c\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"b850519d604fe28b\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"91af01b9b1cc0c7b\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"a1f1a2c43f32124a\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"91436efc448b0d07\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"8d2b526f758af317\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"f50f088ae0ce6239\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"ca7b21fadf6041a9\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"805b613974ff5010\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"4ea310f9b2b12785\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"26720454a13a2af3\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"f9776ceed694aa98\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"fe46a26e06c2f364\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"39fe3d139336a80e\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"edd9552b527a149a\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"dca9f5ad3d485c2a\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"006602a3681629eb\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"ee5c106dce4dc3ae\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"4ca3099e680d78b3\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"c689188c1c33392c\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"0fde95717ae327f9\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"d13d9094fa3ccc2f\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"4cdc1879613a76f3\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"5a40dce67111c658\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"f889f2bf240590b6\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"edb90acd28b8d6e5\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"336a8ec154a36cad\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"b0be58e2ee35cfac\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"0eeef9b97721dd75\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"7e47fb2d0e95505a\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"d6860d26cb77d7bd\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"d7b201f5329e310b\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"d5c3dbfb758bcd1b\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"24de7f6d7647b621\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"7b6af4dad32935a4\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"196c3b3186657d07\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"bfd680a29023128f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"8430face102536df\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f4ff088727a960fe\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"06cf2dd6beb319e2\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"89b573bb5283274c\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"51b08d6ac4ecda06\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"b0db0bc59edd4fa4\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"17e131a2ae406061\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"ab1fa0abe73f5e8d\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"0955e1703bef6ac1\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"66103fc37e96be4e\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"7c56ad21caefb344\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"d8100bfc3e9f85f7\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"054c155f75e4f41a\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"4f6eb03507ed28d3\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"26e70a1a6e6fdbdb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"c4b6be54538700e2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"1111a1b4c0a4c5c1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"4259b64c05928835\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"c8e2032fc4ef7f19\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"98ca3348452142ba\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"8b522518b71075df\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"ab9bd93e22f07fb0\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"0177ba7af8e1e0de\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"33fb41ab604eac99\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"ac3289c746c0a9c8\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"4293a5dcfbe4b286\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"3d885ea5b3fd4055\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"80f12d097c2ea5ce\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"e46fb1cacdbf0db7\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"f9b44b91ece166f0\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"cb16225e9d593287\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"ca1676dcae846ec8\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"0f6433c3319a7122\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"39044f5f7e75276f\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"6df7ba48e2e46df3\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"e236902be3b5d864\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"de88e488c076940b\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"da93d4ef22fa5dbe\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"14d884510fa7aea5\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"d1f44589db363ba8\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"a5793598988b3905\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"a896e2e1de96304a\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"3cc2607c012b4761\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"46255f38f545ab0a\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"4c5d8e73a105be8f\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"3fed08733f83840a\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"faddf7ad8d7202a5\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"b01d8c899b50ec05\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"16178e438f51d318\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"3247bfe53a339741\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"d78e56b895b2ba13\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"1b2bb15e3cc54f65\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"4c1278773d2ffa79\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ec9c83e392887a60\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"53ac78b9e189b81b\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"22b72fd57cc4f252\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"a37f3137d6dc0f14\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"50531f9ee18cacaa\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"6d9d59a5bbe302ba\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b5306b728c62351a\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"8906dbbf4103d112\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"a0ebc126c8d2c919\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"8bca4e0fc67c05fb\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"64e35f8bf88e6a8a\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"b95577d8595f5959\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"c2eed8ecc3dfde58\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"5a0fa8286154da50\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"4ecbc65200aa7128\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"a5c5bff769b7de90\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"5810b3e9d300f403\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"44ed7a62fad4eee1\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"a3bc5e3b20346430\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"be78eed3b2a31f55\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"c03104c8b0a6c765\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"1b11178e15272169\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"cc132325f0bff901\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"cafdfd7edd1f58fa\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"f436340265f4478a\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"0a1383d4d0052ec7\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"04e80d459b1c1e6a\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"6ebeedd895594891\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"ca5a06de420df5f6\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"89435e59ecfda164\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"3a6008eb64c9768b\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"9c9d25fbe2cd3c0e\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"a2a4ac65ed3ae1fa\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"084d038122d102ff\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"f4cedcea469d4a3a\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"82bc501db8befa04\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"3f04a8d9a8c1aacc\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"afc9a1270ed64047\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"07f45d41ccc3f8a4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"975c165b179549dc\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"6d9cb58000cc720d\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"93df63b50b0dfb5d\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"ffa500a4530f9f1c\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a8dff39ca07cdfa6\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"52b105d39e34f6ce\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"400586e022ee2657\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"103d625d7d5befc1\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"11778b7c2184baad\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"d42b13aaf1ea3bb5\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"23bd29ddc1b5dbe3\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"0bd4f01b16032b8c\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"56669baa957f4ef6\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"2ff81a66e597a954\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"e64e1fba1125f30e\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"c613bc706e6c936d\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"abdc65df9b567684\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"ca08bcc7b78b3474\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"5e2ad90252b28ede\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"7446c7ee94484cbc\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ecc6854b93390f91\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"55149c876548532c\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3773a996d6e3b84a\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"695d6f5d284a265e\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"a8ee5c7cd953fa8e\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"46cb5cdd7de38906\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"cd760d867758a37f\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"5cf7753a922fb902\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"ed9cd295ad3cd797\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"f09dafd94471522b\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"d59e9a7e1b2c9de4\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"8a93028686db613c\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"a7f8787c7e349b59\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"b75409f47cff88eb\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"1491036a8520ea84\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"0c19ecf4ee02cd99\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"a4714bb5bf402cb0\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"f3ff5adee77f17e6\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"f2d92d348b6ee606\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"0a01bdfbf4a95340\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"e7bb3523d751c893\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"ba944d2fa0523768\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b537456741314549\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"a0a41937668a61fb\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"442c949b5915721b\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"2ccad9c5cd2acffa\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"030fdc339bfde7fd\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"7e9a5522c075a61a\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"89157ca8afb7444e\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"468f137b45160199\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6ba817b6e77b6327\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"18a7942e39ca85ca\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"a7a0e8dbe4616fea\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"6566f4a097e51305\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"62c41770394fd57e\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"f839665e30329177\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"9c20235f283b648d\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"85d872412c856459\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"11bd278582dc8514\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"8347516637650b00\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"c367a1ddc4599688\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"e8c30205faaedcdb\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f2ab05f1f0b19b2d\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"97dd76c91e8afca5\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"22e10677ef783be6\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"5424daf6c89aa38e\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"d153d39dbb7a162c\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"2aa19f0f87332767\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"dfb50600cafb1c77\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"96e917db683b6278\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"283535e12be5e2fd\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"b2d5d119bdcd3541\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"eea6b3a4b974a365\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"4fe64ce27fd2d081\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"98edab53b62003e8\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"73fa3b02f300e8a7\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"e66971bf4fb1229d\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"fe0beb524f060569\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"1cdf901d0f3974f2\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"cf8c55164e79ac7b\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ca95099bc327006e\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"c648bbd8823b75e5\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"9d12e1d34baa84bd\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"51ee4e221076d927\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"461713378212166f\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"187bc40959adaaa5\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"326c065dfdc45ae0\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"4a362ec19d730189\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"c782426b1804399c\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"b42d6aaa669c3473\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"1f00b890ad736a5a\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"18438dababedd408\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"7fe05e4894184812\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"32a8386bf7022780\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"c7c3a66639f35fa9\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"0b83a1fa9135e099\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"470a72eeb3d4024d\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"7c6ea70b6f0571e3\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"0932a1567148c861\",\"/knowledge-medium/src/plugins/geo/index.js\":\"9d8aa40305be9142\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"cbbe80ff5c356a7f\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"ed81f7d5dff2cdb7\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"001032da44ab0e61\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"993096c533910dc8\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"22e7b6b79eba5543\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"561daa309bdea7ca\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"ea793b93683183b5\",\"/knowledge-medium/src/plugins/geo/query.js\":\"426ad39f2ac13c14\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"e7469f5dd6b6c2fa\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"37935518c6a8ac23\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"f24701484c737710\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"0c56d411cffd9fa6\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"b92f58865fbff8b3\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"f8887072fd0a5b25\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"5f3e72d47a1ede08\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"2e7535c2c70632e4\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"2ddb6dc18e298d4a\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"c9b950c54111960b\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"dd9aa77dc13c9e18\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"051813cda4821974\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3855dc255eae72cc\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d431cb7a2e75e973\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"8ba44f6915a626c9\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"24689d60c7b3bf52\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"10c740a8e1655458\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"918349912facd1b2\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"5e3e2e7efad2b15f\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"adda5c2906f6d875\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"f984417bf4d2c15b\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"4ab405bb00d0dc37\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"086892c122c194db\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"353c58c2bcb36e81\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"3a8ade48929a2fbd\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"1602bcd16e40fac8\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"cf59382324d02958\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"858500c8da312870\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"cd2cf81623c54291\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"34796cb23b2cb747\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"327b854c9fa416be\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"416ea2c0f414c368\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"917d3fee4c0d5ef4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"cde8b99d92c03fe1\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"ea4e57dd0f4a1027\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"828c0b562d1d8696\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"fb0cbdc0b1df90af\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"baabf5c9c74c7507\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"7f66b4c4ef2accac\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"7f63e9e9a55c6a01\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"f1b015f39a025fa4\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"cccfc2e8c38e3f17\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"02c9ef8eadffd2f8\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"97b2914ace562e77\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"b5e979e2a803fe20\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"ce74b793d11d6b60\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"80b35a3fbef1452b\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"07f004e080f92f83\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"38afd0844048342b\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"f38f4f8de4a3af6c\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"48b4e0e73f736a4c\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"2a645968c53ad5a0\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"2e140f9e2f05741d\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"2f30c103280b029d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"d9fde842944a889e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"653b53a356c73981\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"a8cc15192379bb1b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"6ab4d6a78c570c2e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"2f5ebc7a98906173\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"222e838dd946d0e8\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b20f0a62ed724c51\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"16685e5297be88a4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"d9850234462ccb15\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"f64cae0968c8e3d3\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"3a391654e2dd71d4\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"4b63fb685a50a0e2\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"4e9e9cba658993ab\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"95149ff19c693918\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"bba3cd8304770d11\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"b6bd2060c03d5523\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"247f0563c14627ab\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"6c7d7d174d1a4e3b\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"349254fa58c1d4a1\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"fd28e8d9f0ee3956\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"fbc92490f7317479\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"9917991522efcae3\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"3645c89a24a83dc6\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"5c905fa5e59aa797\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"6284d0bdfab738b3\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"816e725b3d802b08\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"4188bf8f416458c0\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"473161b1f9cb6b44\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"fe38b46fb2f2f5a9\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"7e055beb5e0724af\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"cf535acf677030b8\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"8f5d331bf68dcc00\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"bdc5b2b5b2e6b07c\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"6b3d76be7d2998d3\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"c36507ae04cd28d2\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"49ec907f16f6fa2a\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"29d3551f0b0d1241\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"24c251510c06ee9d\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"94b1a316137bc48d\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"77da218b374119be\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"84829f8e3b5c0dff\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"74d74e245a6df277\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"f7b5cedaca45a693\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"6e4e0f8c26bd454e\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"cec1d7abd2d6383f\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"1872536057769599\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"b23b0bdc142a46d9\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"bfb14964d763b650\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"f6f812767768c5a0\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"15d0622b8460fe24\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"e351dca2b382bdf5\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f80d7631aaa72fdd\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"500d28049aab5154\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"baf3b76902513611\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"a218031afe2dbe52\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"6d063f6995305b6a\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"f98ed5179be1eb67\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"f8c0720173a1bf0d\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"a94d62b07e425859\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"cf73a152dea679a3\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"852536a42d10dd7e\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"25a2f60ab22f7e56\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"4937e889c17c5727\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"152af66f2c114015\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"6019bbc96676fb23\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"e6b83152a2bbcbc9\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"1f5f1a33c8f7cbe5\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"baa747a034412d3a\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"a0e089573f5af64d\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"06dbbc5759ce4b71\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d3485e9a71556d57\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"1ae8c7431aa410d9\",\"/knowledge-medium/src/plugins/recents/index.js\":\"374afe9f934ede1c\",\"/knowledge-medium/src/plugins/recents/target.js\":\"0f3fba18a451691a\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"d3833c474b388d7e\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"c431a00bea1f6eda\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"815e00aa4432d6b9\",\"/knowledge-medium/src/plugins/references/index.js\":\"f7bb73b672228b88\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"3fa909c02c9b4d0b\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"23b4627b36ed936f\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"fe18cfbc6ac93ebb\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"ab48bd080a165cc0\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"06c03e5d45f58db9\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"fabb505aebbe8b6c\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"ea783664bf2a74a5\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"8b582bc0f97f6459\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9a6dd70ca3af65e3\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"c6c4b6c4025e1c3d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"fcbee7a75162aee6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"151ea97e59f4d5bc\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"5c47f16fad3f54bc\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"96185e52756684ac\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"d7e74064b4132387\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"84c27c9b46252ec0\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"04093ddcf55d2aae\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"7c271e7620534709\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"d84877e1d099c598\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"061dc9828aefb82c\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"c41bdfc3f8e9395e\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ce1dea8d32971318\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"9feb76faaf873645\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"9138af0626305cb1\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"1177f9e1cfc32732\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"d4cb95127ac67624\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"a8421395ea450d54\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"3d6aff367ecf5191\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"51f626e92f0925f7\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"b5b8dca92f071473\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"7ad942f76c8f8c07\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"661452c3105f7ddf\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"eb28d20045f81408\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"af83b07b5f80918f\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"8919ef292cf78b19\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"2d3c0249e98d6cba\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"07768bb4c900a5ea\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"6b56f4868997979f\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"3baeac20234fe3bc\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"1d14f2a2502f2821\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"c18a7cf0f50209e3\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"da919d262b7ff756\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"085e8ddfca190aab\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"952c3c7a24d2887d\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"5f900ba79726d00d\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"6606bd9bee0ed721\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"ae60ddb4d2ebf4b1\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"db1600830b4a71f7\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"38f8d88e08629ed7\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"c7eccb250f4dac52\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"7eee7cd0b9f01bed\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"63e8e1923fa1aa54\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"99ffbe93910b53bf\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"79af9cfe9396f7e4\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"93df257a3ababfd3\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"213eb8d346d96235\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"8b46df9a0cab4925\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"443b399b66b3aeb5\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"d6c7cbf4a32968d3\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"923d53e5afddda11\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"8693f293cb966545\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"9a2a509cf64cfec7\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"310f171304240ac5\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"2761c473dd6fd4b1\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2406a155b42983d9\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"68ba4a579e9bb369\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"f4b40eb1ef5ec866\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"3e6f50cadec3da36\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"c52abcd4fd2270ac\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"9df4669e758e8924\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"61ec35a30b526a06\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"a4db37afe2bc4b28\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"c49d628ac85fd1e0\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4aab4aff8b7adcd5\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"27df3fc8f6db19ca\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"dff17cf985c42462\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"cc316c6a8b282f4e\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"6f87fd453771e1b2\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"5aeb8e6d6251cc88\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"ac88ec56bb873ce1\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"8661cea6deab0ff8\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"6578c7bf96263fd0\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"bc7e4c1fc7241776\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"161bb9b899f6e4e5\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"0985fbaff793726b\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"a73fecf21605e05f\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"a169598ffc150685\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"e440d93ce2518275\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"3133c422fc96e632\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"858aa101595d944f\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"42f5488d122d0020\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"93890e33588f4e56\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"63554c63df1e36c9\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"544aa944c0ef6478\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"de6b50c27026c87b\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"5e8f8be03127c5f8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"ccb09cc9d9f47d3d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"85e80e83e435be8e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"4988cbadfc6ab2bc\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"f530032c2fc40c94\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"d1aa1c4111148369\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"ce6c562bb6d17f4a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"db64ac2ee2a203c2\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a08bf90701c9e59d\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"73fbdb46ed23a481\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"6fd1a3cfd0cdbb75\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"8bf71d89fc707b4e\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"9f3e943106f6069f\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"58753a5d7bfa38ed\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"bd11e7a9dca93c71\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"521e777c14dc5542\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"ba863c225154ea07\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"09ddda6954ab9b9c\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"cff1f2f74047b240\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"7ac825c7a6c8efaa\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"259cfc1beecd5fcd\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"6070bc636d2b9290\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"76514973aa8bf344\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"e6a49185f9ba27ab\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"aebf041e18211b8b\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"c66d56eaafec70e8\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"d24f1eb44af90512\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"baa9b16fdf290a8c\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"532cbd33ac810c0b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"04e1b01eabb6d93f\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"a95258d11b230fc6\",\"/knowledge-medium/src/plugins/tables/model.js\":\"d796195ea3d98ebe\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"9eff25bd2e34f111\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"cd410488f94b7317\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"94f9326ccf7da4a2\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"a13c260387921fe0\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"b7f3ce287a7594d2\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"5e96f750a8fc11b5\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"f17b9f82a1af7504\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"70ff0ae9d8419635\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"6046fb8163e1da51\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"6700da998a9332ad\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"da5b3fc013df04b1\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"4c8c534e535c2470\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"90dbed73cf6333ff\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"e262f0f2e1fd8c41\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"70bb2d37ee4a4e38\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"4df678ea5d0e1d17\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"e10fada1f30e2e42\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"f9a0998359677c09\",\"/knowledge-medium/src/plugins/todo/index.js\":\"1d40505c3c556c8b\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"506930d3856db3e5\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"d2d7631d0821036a\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"d278b382ef8e1a5e\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"07777845223c4302\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"bf7bf83455c6a15c\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"2c7c8c163714c433\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"4abc918f02c017e3\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"1646668001eba306\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"12d644695e5cbe32\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"8714114857eaa8c1\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"e5131a6e3f55d226\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"398cffc32968ba7a\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"7ca920d5e969d122\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"61180271cd897075\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"30f53af1fd51799f\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"b3945155a1ca58c5\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"8becac8c0269036e\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"d5f64a3b8dfb09d3\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"861b790aa4625a27\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"9c9a389bc2a4c5ff\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"8c039fc4b2a3204d\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"1c48b4417c30ad49\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"6ade6eb4c4ab8cd0\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"4100c763431d8830\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"7dbffcbb5dc8db53\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"76aeb43eabc38b12\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"9057f612e90d7a7f\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"9ab6bfc138c5e837\",\"/knowledge-medium/src/registerServiceWorker.js\":\"a46db65b41a4a3bc\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"0d6356580bd3ad9f\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"bd09bd0ead6ea318\",\"/knowledge-medium/src/services/authStorage.js\":\"e4ee69c0094f9d09\",\"/knowledge-medium/src/services/powersync.js\":\"f420fdd0d15aefd2\",\"/knowledge-medium/src/services/supabase.js\":\"dd8175f40988ce32\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"af5e8e3d0e4935ad\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"ac9b5b6d72321ac2\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"4547f66894252c7d\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"eeb053a48ffbd3d4\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"a00e7aa547999512\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"4a9c0cc18877ab78\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"c5fde3db8908683e\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"54e712eadf7cad17\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"444310f6735f4c3d\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"ba0ccabbb587bbb2\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"2b293303b1d08c62\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"8a933af4c7bc0a29\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"49f85c297c1794cd\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"43b7330bd4210438\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"726b033abfe7b29f\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"bf188a365c6a12e3\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"7688b4afc65148c3\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"d886acfd00444331\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"da703357a88a4184\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"b160578760d3b46b\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"c4481e380bd5803b\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"d50e4058918bff2f\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"e96b653122e76577\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"cbfd45c25c09a538\",\"/knowledge-medium/src/shortcuts/types.js\":\"1c3e84172050eb46\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"56c5d782d822f2e2\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"49e576e3b089f0a1\",\"/knowledge-medium/src/shortcuts/utils.js\":\"1339a3c9d83585c6\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"cbc797e50f76bcbc\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"31f9666ed3904561\",\"/knowledge-medium/src/sync/byteTransform.js\":\"381ff946cfb1d61f\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"ab000afe9c56db70\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"6b0348b346aafff4\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"24fa926bcc416f8b\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"d69c72a37b1248a5\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"b22012fa4060c8ff\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"23cd01989b5a1924\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"4b0c84bf29a837b3\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"4974ce1f4d951378\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"554d2aff42a970db\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"633ca3270e5c495c\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"22bb4f38ff3ab2a0\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"72993dee144d6a11\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"ac330264049f5938\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"4f030881eca2201b\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"d08ad8a68525a994\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"4d27cf589a385f1c\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"c5db51c0666d4493\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"0577d0c05dd12ae0\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"2942ebeedbd57a89\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"5e61c6d304ddc2f1\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"46da5edc4ec0600c\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"761eb30754d815f0\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"5af2a52d02a60ec4\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"d1fc2781521fa34d\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"77197d730106ec80\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"a96ee7f306968613\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"37da89c2d8b54fd3\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"5d6bd0c36df1e772\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"d2420a95c6a5c4dd\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"4ac9759a8c6cac0d\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"dcc19ad1a3afaa19\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"f9a689535ea7fb09\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"e705eb25aa1fb0f7\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"b95fee29c068dd62\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f5dbf2e65575d48b\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"b730daf96eac412b\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"1ae0d0d9c593f1bd\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"3a0d5a1de547973a\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"80fe991ed6ed7f75\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"856e5f72665e24c8\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"438908b0c6ba71b9\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"e77404f18eab3fc3\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"004d040d8bec7361\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"c332dd4e9b8f8e5c\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"b9476a48079ea993\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"c88d0af23fd80e9a\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"e058fdb79f6564cb\",\"/knowledge-medium/src/sync/transform.js\":\"259d2c232aea40ad\",\"/knowledge-medium/src/themeBootDefaults.js\":\"466f6b1dc4959e10\",\"/knowledge-medium/src/types.js\":\"8e58e3f6b20f2e0e\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"9f3c72951dc3b8c5\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"b5df8bb245b84ecc\",\"/knowledge-medium/src/utils/array.js\":\"561d15be68338910\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"41fe5d44c0443dee\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"12d5716da4aae999\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"3bf83f03f0a2eabb\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"666fa5ab4ebe6965\",\"/knowledge-medium/src/utils/callbackSet.js\":\"c3dd0de6485ec7f6\",\"/knowledge-medium/src/utils/clientId.js\":\"ca709ce7ed412662\",\"/knowledge-medium/src/utils/codemirror.js\":\"a5dc591dbfee46bf\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"3eb846b902bc0b08\",\"/knowledge-medium/src/utils/copy.js\":\"53b1ec77aef2b106\",\"/knowledge-medium/src/utils/crc32.js\":\"2d831157aa546c72\",\"/knowledge-medium/src/utils/dailyPage.js\":\"ef9ebebfb48acc2d\",\"/knowledge-medium/src/utils/dbForensics.js\":\"50d97469e48750a8\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"be26b4033bda0121\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"1e31dcc117069ab9\",\"/knowledge-medium/src/utils/dialogs.js\":\"5bc9c98a78312e71\",\"/knowledge-medium/src/utils/dom.js\":\"49e65553c7ad712d\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"c8775abc961d6635\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"5280a497853fd589\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"08cc5e4064348da2\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"abd739637db9b883\",\"/knowledge-medium/src/utils/flipSlide.js\":\"2c17a821bb4746f1\",\"/knowledge-medium/src/utils/fnv1a.js\":\"ba0a3c9a622c38c9\",\"/knowledge-medium/src/utils/formatBytes.js\":\"b52dad803afb22dd\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"58d3251db2016884\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"fcbad44dcb3eb0e9\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"0fba83a765e3ff05\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"1dedef31808365d2\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"7e7606afc84fa958\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"929ffa084778bdde\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"441a51a7e5ee5722\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"8ce5d3ce23692193\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"7f8d524d2814f1ac\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"638afc998d80d302\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"fa409d16ddf24312\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"b5566b3f681939eb\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"fd1d57e36a090b60\",\"/knowledge-medium/src/utils/markdownParser.js\":\"a5da03b04d57bf3a\",\"/knowledge-medium/src/utils/memoize.js\":\"385f6e4d2f989516\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"2619f5da23fda4b5\",\"/knowledge-medium/src/utils/nameList.js\":\"f3a5813283f87c32\",\"/knowledge-medium/src/utils/navigation.js\":\"462d27569d58da29\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"3619d3a2e7c47edc\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"2b06c0dd4b96d19f\",\"/knowledge-medium/src/utils/panelClearance.js\":\"3ea2db56dc5dd240\",\"/knowledge-medium/src/utils/panelHistory.js\":\"2d9bd08e161f8ad5\",\"/knowledge-medium/src/utils/panelLanes.js\":\"1b6184b492870379\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"8d5049089a2d587e\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"fabe1b6a0c010714\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"a98c360f75e0cedf\",\"/knowledge-medium/src/utils/platform.js\":\"8a62a348f15ab96d\",\"/knowledge-medium/src/utils/pluralize.js\":\"41c44c9dd6c39e19\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"e686efca0b01b239\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"63db0e5346ca9a57\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"f930f507777e6180\",\"/knowledge-medium/src/utils/react.js\":\"7dcf4cf6d9843cb8\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"09c3202037b2aeea\",\"/knowledge-medium/src/utils/relativeDate.js\":\"96bf464269772fbc\",\"/knowledge-medium/src/utils/relativeTime.js\":\"6c3522ce43f4f046\",\"/knowledge-medium/src/utils/renderScope.js\":\"347e41167da69777\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"9e8d34079d091289\",\"/knowledge-medium/src/utils/routing.js\":\"e25fb9bcf763b9d9\",\"/knowledge-medium/src/utils/safeMode.js\":\"531dcbf2da75fdfe\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"732b9b5353bdb638\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"a59e0760a176cd72\",\"/knowledge-medium/src/utils/selection.js\":\"f15661a991fbfcbf\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"b4e8790d3c03fe39\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"ca577868e5a1f10a\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"0b60a70324a27cee\",\"/knowledge-medium/src/utils/state.js\":\"cde59d0cffed0261\",\"/knowledge-medium/src/utils/string.js\":\"5535a38a0d52429e\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"e9abb5cfb6c48236\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"d681c56f42916f8f\",\"/knowledge-medium/src/utils/toast.js\":\"c161436e1a8000f8\",\"/knowledge-medium/src/utils/toggleStore.js\":\"cd1d0f243a68cc5c\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"156116ea181185f8\",\"/knowledge-medium/src/utils/userActivity.js\":\"638cd30b40d95ffa\",\"/knowledge-medium/src/utils/viewTransition.js\":\"2eb7ccf91055c791\",\"/knowledge-medium/src/utils/viewport.js\":\"43b6572f06681165\",\"/knowledge-medium/src/utils/webLock.js\":\"34344af3fd498ee5\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"8e67052f7a4a7884\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"ae36b8589c67c74a\",\"/knowledge-medium/src/utils/zipArchive.js\":\"667c3981bc44f31d\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"49b9d72f74e08df6\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"239d769360c1f547\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"196303dabdde932d\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"b68ff5d3ef6d2b18\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"4df4a4048e81248e\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"d1647cc7f1e12d7d\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"7058930f5abe41f0\",\"/knowledge-medium/src/vendor/react-dom.js\":\"fcf911d198a3463a\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"5d661e8ed47feb54\",\"/knowledge-medium/src/vendor/react.js\":\"cf1eaee975743c17\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

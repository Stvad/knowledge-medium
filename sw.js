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
		buildId: "0d5110f8ee82-e3634aa3",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"e71743e1efd78e1f\",\"/knowledge-medium/index.html\":\"e71743e1efd78e1f\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-DLOcWWwL.js\":\"850f219ddf073864\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CCl0iEyf.js\":\"ecd1e7572ee8d153\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-Be4CRYBm.js\":\"a633cf7f9b8d8a9a\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-FAfYH73i.js\":\"324fd1561032e314\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-2Kn3c2w0.js\":\"d86006be1a33aada\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"78b54c5a594e2fca\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-yWk54ani.js\":\"9ab0e61c1c5c42e4\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-Con1Z1Ef.js\":\"096bef330ba5142a\",\"/knowledge-medium/assets/MemoryVFS-B3TIXXid.js\":\"074188e1e97c44a2\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BQy7ncmx.js\":\"b2aa564ede7a66f3\",\"/knowledge-medium/chunks/FacadeVFS-DMLMJl5n.js\":\"f74cec60c180d3eb\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CuoXirYS.js\":\"e313c802201865ed\",\"/knowledge-medium/chunks/MemoryVFS-BJ5sIc3N.js\":\"cf19dac8b8e5cde1\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Bxgh18q9.js\":\"eb535d3e27839860\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BXUm6xtJ.js\":\"2be63709702fe3a6\",\"/knowledge-medium/chunks/Preview-6Qe-yMRY.js\":\"0d8ccce05dbdda83\",\"/knowledge-medium/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/chunks/card-BkfGKI5p.js\":\"e87d56a99e49f2a6\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-DU5Z5f3m.js\":\"9646b2194897f544\",\"/knowledge-medium/chunks/freezeExtensionImports-Cravo6JD.js\":\"40c0cb85f900839f\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react--KwqBybQ.js\":\"eda7ca49019799b2\",\"/knowledge-medium/chunks/react-BdEGj1_g.js\":\"ef7d188f053ab12c\",\"/knowledge-medium/chunks/react-Bw9ORXcp.js\":\"a667736f38fceb12\",\"/knowledge-medium/chunks/react-CeypFU7Z.js\":\"769a901bc62a32c2\",\"/knowledge-medium/chunks/react-Lfo8Gx79.js\":\"46f7e9bbc18b3f90\",\"/knowledge-medium/chunks/react-NYyCsotf.js\":\"81665bb3393c20e2\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BGh5Dh6A.js\":\"3f866572bb936ea5\",\"/knowledge-medium/chunks/react-dom-server.browser.production-C97Fxm-n.js\":\"af1331574fecb9b4\",\"/knowledge-medium/chunks/react-dom-server.edge.production-83RyoCjG.js\":\"5c7a7a603cc915b4\",\"/knowledge-medium/chunks/react-hviaKs0y.js\":\"8f02999b597c987a\",\"/knowledge-medium/chunks/react-r9vjVv1z.js\":\"d72534b78c102256\",\"/knowledge-medium/chunks/server.browser-Csi3Yo1P.js\":\"088557ffc914dd75\",\"/knowledge-medium/chunks/textarea-0BcM88C5.js\":\"c707a05545c94b94\",\"/knowledge-medium/chunks/ui-ay0vrEFQ.js\":\"ed6d8e8d9123d072\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"a5d93dd517a44a20\",\"/knowledge-medium/src/appUpdate.js\":\"931b8d081f3e7a4a\",\"/knowledge-medium/src/appVersion.js\":\"950a57130563178f\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"45c4a3eb6eb3a52e\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5c1ff72f80be7cd9\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"eac7105b56515c8e\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"cb079b6db5644620\",\"/knowledge-medium/src/components/BlockComponent.js\":\"aac73759461155a3\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"b4a60015d450ccc7\",\"/knowledge-medium/src/components/BlockEditor.js\":\"d8601c5b68fa43ab\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"d6c9e8d551dbf809\",\"/knowledge-medium/src/components/BlockProperties.js\":\"707cb1d3790661c6\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"912463f633071aa4\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"f1921a58fe65196f\",\"/knowledge-medium/src/components/DividerHandle.js\":\"342ae2be8195da11\",\"/knowledge-medium/src/components/DraftEditor.js\":\"422b02eb04ed0212\",\"/knowledge-medium/src/components/GutterPill.js\":\"3da8ea2493181a60\",\"/knowledge-medium/src/components/Header.js\":\"1aeb9280b184b5ed\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"444e3238f0666d08\",\"/knowledge-medium/src/components/Login.js\":\"4d58b0500277af60\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"a2e9c71e0aaeb3c3\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"5ae589f801c5448b\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"00e372cb70f3d8a6\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a6da540f55d9eeb3\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"b51ec9461e1dd539\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"7c4368ab9ab6cdcb\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"78c28e08c64baa1c\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"4e764ab00fc1610a\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"01b4add3e5c7a0ca\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"4993be877d2928ca\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"cc1914eef3147331\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"73961ae4a694f6db\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"1e31cbabe6d8bcd9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"e412f96e5cf90a41\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"4379cc923284ac4e\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"49d85b1bcd4fb7bb\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"a54a62c93e0f08c7\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"7fed26c7e9f50383\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"3d946f9bcdb57535\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"82ed1fcf0109b001\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"a384cfbcbe793e3c\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"3990fd590df601e1\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"56a9a845d0dbd95c\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"19287cefbcc2ea3d\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"3b4d53866b84e058\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"1d2a115b7de86237\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"ec7977001b63ccac\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"9437cc0e7d579639\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"5f991ae488894dd1\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"b06986cce9a3c600\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"bdb6c5d3fadb1447\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"07324d87f2152f0b\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"c541479fa83c7260\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"3db4aa7f1ed97229\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"876da0dd7178ada9\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"c871087805f9b936\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"d8b9a8f97a74925d\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"2fc3ae7cd4c45439\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"6847b82c16d79e7f\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"aaf2e7ea1d3841ab\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"f4854eb012674157\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"c68101acfb549ccc\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"4ec696dc58aea8d9\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"6f1d647b69a12071\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"647ca7d0d0263769\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"d3946c6d1f8d67a7\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"24bc46fc53f2cf9e\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"80ca0e84eeb550ba\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"c55daff2e374e521\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"06dcb4af22a4e5ba\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"73d935dfbdf3529e\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"73cf7156923786a3\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"a147de169b3bf527\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"bc74c0324a7e102c\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"e610d08b93374ddf\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"7433a6cca8d973be\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"64d91a561311b9c1\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"bf46c889454b9c6d\",\"/knowledge-medium/src/components/ui/button.js\":\"de18933ad7eb61a7\",\"/knowledge-medium/src/components/ui/card.js\":\"2e8a1fe5fc5f02ea\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"fed417f55a2af443\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"0cb3435333ec3483\",\"/knowledge-medium/src/components/ui/command.js\":\"b15d0849f0788c0c\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"35446927a40a46d2\",\"/knowledge-medium/src/components/ui/dialog.js\":\"d022f92b6d49101a\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"0229b8c342ba60d9\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"d3b44c330611ec9e\",\"/knowledge-medium/src/components/ui/index.js\":\"cb3bac2ca590f490\",\"/knowledge-medium/src/components/ui/input.js\":\"5d96cee5b17f23b0\",\"/knowledge-medium/src/components/ui/kbd.js\":\"772329a7f9ad1f20\",\"/knowledge-medium/src/components/ui/label.js\":\"f585bb559b8d7fa7\",\"/knowledge-medium/src/components/ui/textarea.js\":\"9022ed9d05b47348\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"9eb95f3d508e8543\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"42038a4ae0cd0bf2\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"4ba28a4958efeb2c\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"e657a14010b33aea\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"e97ed55f0ae758bb\",\"/knowledge-medium/src/components/util/error.js\":\"a88e15e8b7e96d47\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"981f5eda80722dfb\",\"/knowledge-medium/src/components/util/suspense.js\":\"362fc65996dc3317\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"907aa5c5faa9eff8\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"05482918cbd03946\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"4061cce0216dae09\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"245d00776e1af926\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"40badd5d4b00321c\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f6b8573cf0e4c082\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"4ffe02a8b0b61cdf\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"a042c9ac1b30bddd\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"40e6e2ce98d051da\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"3d39f637495901d3\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"10549090493879e8\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"306eead81bf94492\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"7269d3959860fdb5\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"009c45a76f79a44c\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"50fcadaeda7def19\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"9fc251431f534b9e\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"25f8214748381039\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"784c1187a2eb9490\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"52e5d1d1c6c609aa\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"30a377efea8bedf1\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"23555550e6366eb0\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"20eec0f28af2b388\",\"/knowledge-medium/src/context/block.js\":\"857a5d662b3080e1\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"acdc7d5d6cdcb1b7\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"b2d926a43d66795b\",\"/knowledge-medium/src/context/repo.js\":\"ed5900e8b72647e4\",\"/knowledge-medium/src/data/aliasClaim.js\":\"99c200086e310068\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"3c29888bb334b406\",\"/knowledge-medium/src/data/api/blockData.js\":\"e4c8678d03a11f8a\",\"/knowledge-medium/src/data/api/blockType.js\":\"786aa8fc1cbf54b4\",\"/knowledge-medium/src/data/api/changeScope.js\":\"946e6f991ec52833\",\"/knowledge-medium/src/data/api/codecs.js\":\"544367a343f80d5c\",\"/knowledge-medium/src/data/api/derivedData.js\":\"7841619479d89eab\",\"/knowledge-medium/src/data/api/errors.js\":\"8cd17084b8f7b74f\",\"/knowledge-medium/src/data/api/events.js\":\"8d17fe88fc1cc546\",\"/knowledge-medium/src/data/api/handle.js\":\"caadc0633d2b0e86\",\"/knowledge-medium/src/data/api/index.js\":\"297abf3cb1001163\",\"/knowledge-medium/src/data/api/mutator.js\":\"67f0f705d06b964e\",\"/knowledge-medium/src/data/api/processor.js\":\"15b898f76566d99f\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"afb0db6dc7be7971\",\"/knowledge-medium/src/data/api/query.js\":\"b2dc0d3cc7152b23\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"5bf92bd01d0c371f\",\"/knowledge-medium/src/data/api/schema.js\":\"caadc0633d2b0e86\",\"/knowledge-medium/src/data/api/tx.js\":\"caadc0633d2b0e86\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"e9b1c618e0f033fb\",\"/knowledge-medium/src/data/api/user.js\":\"ad37f18e75775d5d\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"f1f7b3ab53f6241c\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"4fd88675f491365f\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"584f254feb08fa5d\",\"/knowledge-medium/src/data/block.js\":\"98c02d5977d82d46\",\"/knowledge-medium/src/data/blockCache.js\":\"d4aca2cfe0dda263\",\"/knowledge-medium/src/data/blockId.js\":\"b31e1e1a93186176\",\"/knowledge-medium/src/data/blockLiveness.js\":\"5d8c2d8f37fe887e\",\"/knowledge-medium/src/data/blockMerge.js\":\"e154deb1c7c17b03\",\"/knowledge-medium/src/data/blockSchema.js\":\"d8276acdf0c141e2\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"99002f8e0b604dda\",\"/knowledge-medium/src/data/blockTypes.js\":\"b5cfe832f33421fe\",\"/knowledge-medium/src/data/childrenView.js\":\"59dbbb7977c71e79\",\"/knowledge-medium/src/data/clientContext.js\":\"bee10ab768ebf09b\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"e8e983bfef6525c4\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"3ace2b4c11ac2589\",\"/knowledge-medium/src/data/derivedIds.js\":\"26545af5f0dca3a2\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"b722efddc8647425\",\"/knowledge-medium/src/data/facetBridge.js\":\"97aa21939d31e640\",\"/knowledge-medium/src/data/facets.js\":\"b97361f1ceaf6231\",\"/knowledge-medium/src/data/globalState.js\":\"f101a6348f6d55df\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"892723371a85271c\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"2caec0641980ea5a\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"ba8b33f54d1dc221\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"29d7e6f8a9b60714\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"b64b8e4cfdcbdaa7\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"ade94a274a3fad7a\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"cf1e52b0433d5dd7\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"73310b3817368909\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"faf9a7befe441900\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"e88c1ef1f1c83c28\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"76d2253076ba4206\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"3623dab26fa06bc0\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"37be0e60606c73cd\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"ea9b410eb5a0445a\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"28e26c6b24b01346\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"60cc22ab22668ff3\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"9963cb748e988f28\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"7eaeb14a6499403b\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"49b764d5e8402e7d\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"e1afcdc0acbecc90\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"2477cffa6247b6a4\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"e161332a385ffaf2\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"f6649479b2ceff1c\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"bbc2b94f522f1951\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"dad6f27af409e657\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"7a20f81e316741cf\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"428708fa61dd8d47\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"4aefd6c03ad93d0e\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"a6c0ed1ce2f2951a\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"f733ba33c6b37d49\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"73d82d0e0c1ab1e5\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"2fa87568c7701a8d\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"dfa152c2ca169af4\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"4dbfe7426f3d8ab7\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"8cf8c834efd96380\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"924826690fc0ec58\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9f797bc0c93b53ce\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"bf8b64eb56741486\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"f5c032c69d61afe4\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"52671c9015a0b773\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"bd1d7c7384dfb36c\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"e3c0a35017b5d739\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"42351ee449c0085a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"32a1c2c35a041b83\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"580020e5e221aede\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"6c7c3dd245cc06a2\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"61768971a7f11e33\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"a846aeeadd805938\",\"/knowledge-medium/src/data/invalidation.js\":\"c29d58bc25a20376\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"815711f0aaffcc0f\",\"/knowledge-medium/src/data/kernelPage.js\":\"8af2e6a705de2847\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"7ffc044dc8c53586\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"e00126d80d23056c\",\"/knowledge-medium/src/data/localDbStorage.js\":\"7f70e1d3d9e700c0\",\"/knowledge-medium/src/data/localDbVfs.js\":\"12ffb13e8c3723ba\",\"/knowledge-medium/src/data/localSchema.js\":\"7a6a8ae9ac2e946a\",\"/knowledge-medium/src/data/maintenance.js\":\"02f098ef80b64ad2\",\"/knowledge-medium/src/data/mergeProperties.js\":\"8c9fb05899a49287\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"1fb99472c4e237e0\",\"/knowledge-medium/src/data/migrationsPage.js\":\"92a5192dda113169\",\"/knowledge-medium/src/data/mutators.js\":\"7d053572f898f3fb\",\"/knowledge-medium/src/data/orderKey.js\":\"7e68eb43b37968b4\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"78ce057e8218b279\",\"/knowledge-medium/src/data/outlineSurface.js\":\"4206680519ed2790\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"c46dcf933dedaefc\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"1d8b8f89ceaaf8b4\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"1ebd04a4ddd16f1d\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"738fe57427e45e1d\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"90c306149deec583\",\"/knowledge-medium/src/data/properties.js\":\"fe85fcfd9fac2243\",\"/knowledge-medium/src/data/propertiesPage.js\":\"be51f000606184a3\",\"/knowledge-medium/src/data/propertyChildren.js\":\"033103f49010d19b\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"e928b175891ae690\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"6efca514e8dea9a3\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"00e0ba7923e93861\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"adbe1e504b015844\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"b12388b1a6621186\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"6fd7214b76a95e4f\",\"/knowledge-medium/src/data/propertySeeds.js\":\"e36f852958bef83e\",\"/knowledge-medium/src/data/recentsPage.js\":\"1cb1a03a34d00439\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"f2aeb9996cbfe0b7\",\"/knowledge-medium/src/data/referenceBlock.js\":\"bd3af70a5a129d51\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"f3a3cb8cae2d9dee\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"1cec4af620dfc741\",\"/knowledge-medium/src/data/repo.js\":\"2e1703b59fe1ccf7\",\"/knowledge-medium/src/data/repoProvider.js\":\"1661782f6f66d31b\",\"/knowledge-medium/src/data/rowProperty.js\":\"95cba4066d95b056\",\"/knowledge-medium/src/data/searchFilter.js\":\"de306aca383ac5e0\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"83dbeb7a2d384bf8\",\"/knowledge-medium/src/data/stateBlocks.js\":\"261fcbf7e94ff22a\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"cd1dd08441df40fb\",\"/knowledge-medium/src/data/structuralInsert.js\":\"ef67cddb346590aa\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"2941c4c08f53ab35\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"528c7c3a84b8296c\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"8d28060370118f34\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"27234fec18cefae5\",\"/knowledge-medium/src/data/targets.js\":\"9d982a5467adc4e0\",\"/knowledge-medium/src/data/typeColors.js\":\"2cd4aef55d21a425\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"2895e7cff6d9f1e0\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"0a2f76a249cc7ab8\",\"/knowledge-medium/src/data/typeExtraction.js\":\"57f882a37fb2275e\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"6ed985c24b98ab92\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"0afa7215e5720f00\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b554e68ed51ec19c\",\"/knowledge-medium/src/data/typeTagger.js\":\"fd9119635da6cf53\",\"/knowledge-medium/src/data/typedRecords.js\":\"14ef7116f740a0b2\",\"/knowledge-medium/src/data/typesPage.js\":\"0edc839b0ef3ebd6\",\"/knowledge-medium/src/data/userPrefs.js\":\"cf480b091d5f3e0e\",\"/knowledge-medium/src/data/userSchemasService.js\":\"9c81689e39b11d33\",\"/knowledge-medium/src/data/userTypesService.js\":\"b296c237f17580dd\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"c73e034edf25cb5d\",\"/knowledge-medium/src/data/visibleChildren.js\":\"b1af85fa361bf2c9\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"a4e5b7ae151a59f6\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"a3b2069ef528b46e\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"60844eabf26e8eb5\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"c2bc14d77092e293\",\"/knowledge-medium/src/data/workspaces.js\":\"15f6a1c210cc3d47\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"1279c5f48ab49b86\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"199c36516d4891f9\",\"/knowledge-medium/src/editor/atTrigger.js\":\"ab9298479fb448f2\",\"/knowledge-medium/src/editor/autocomplete.js\":\"31b0b5ae497cb92a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"fc4d285c25fa7219\",\"/knowledge-medium/src/editor/contentFlush.js\":\"4e8c7885bb140809\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"86f0b8af1f56e981\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"2bb5a67314792e03\",\"/knowledge-medium/src/editor/insertImage.js\":\"0fb3f25d8130c34b\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"04c7af34a7137beb\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"c0be104cdf9e3383\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"d625ea6aacb89cfc\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"1237c6fac35c9aeb\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"43fdc6c5518cac72\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"efaa7186ba14e7ac\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"5c30eba5c65cd745\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"be9c76967bcffada\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"1ac19c8b68ab3965\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"62a4b2e3b18461bb\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"401591665f1406da\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"623b907a2c42655f\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"e253cd82228a2ddc\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"e0f806d17008e306\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"a13e2ad2c0349d2f\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"d667eac7ba3ecab7\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"a37d0c5b7a361d96\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d03614c3806993ad\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"9eaa92e0db9d9737\",\"/knowledge-medium/src/extensions/core.js\":\"9280e01536a93263\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"6f21bbefa8ed1cda\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"c3c67c47297db457\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"a8a2090e9526c649\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"53998f452416be81\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"af69282ddb9467cd\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"06d1bd539705a3e9\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"f394e4cd0dc3f849\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"b1f4b2521e1cf481\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"ec7d04a3549d0398\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"2e18d58a34f77de0\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"4709e621e1cb7551\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"389905888a90f43b\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"2ebc6ba324ed7560\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"d430b3fb8dade740\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"ed080550b71593ff\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"acf8b865b1fb4ffa\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"cb00ed5d27edf5aa\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"dcd1e3ffb5e395b2\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"99e7354b290f2dcf\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"0dbbd4c1602a7c39\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"d98010338a519a5d\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"c113dc17ceabb090\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"7dbaaddd435e19ab\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"bc33c1bc90aec7f0\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"1f2776c50d5539e6\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"2309d30d6f0d6f2a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"1dd91de8445ed58b\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"cfdd045e3bcea0cf\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"108bb5222a1fdbc7\",\"/knowledge-medium/src/facets/facet.js\":\"7174dec8e526a204\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"acda1ab052ce3882\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"07b07d8304ebb4d8\",\"/knowledge-medium/src/facets/togglable.js\":\"83bd1b3e37a325dc\",\"/knowledge-medium/src/facets/variantFacet.js\":\"686da8ed879243d9\",\"/knowledge-medium/src/facets/verbFacet.js\":\"369e106332e9fa57\",\"/knowledge-medium/src/hooks/block.js\":\"c5cfe7c3d1321daa\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"795950ca05dc842e\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"e7c03376a28e5285\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"f18a96f66fe5c916\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"7fdee33550cf9e0c\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"eddaa421d1e7e290\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"2ea69e347280ba6a\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"95f3f6d810dc3d58\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"0576b6d6a2effc83\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"9c73595ba48dd875\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"923198874dfb15bc\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"3ef419c3b6b9ff85\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"75917cb2ca916777\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"4ef8ca270524c437\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"b3b1bbe6f413f65c\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"aaf5dbe6f87e0a43\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"68f1347314eca509\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"1327f0041981a707\",\"/knowledge-medium/src/lib/utils.js\":\"3739e25a3c3a6729\",\"/knowledge-medium/src/main.js\":\"a7ea0a9a55679ac0\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"98779c302c4be52a\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"b1e375f55c6d90b4\",\"/knowledge-medium/src/markdown/context.js\":\"077a286b1786c0f1\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"ebf90ad65053c596\",\"/knowledge-medium/src/markdown/extensions.js\":\"4cd06e6f302f4204\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"1f34d02c8a5588b8\",\"/knowledge-medium/src/minimal-editor.js\":\"d9932682dd4df14e\",\"/knowledge-medium/src/paste/armedCut.js\":\"f1c58dd5b42b6f36\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"52f66a0b27e7d06f\",\"/knowledge-medium/src/paste/clipboard.js\":\"f47e225c6ca1120e\",\"/knowledge-medium/src/paste/decision.js\":\"c488dace79f28621\",\"/knowledge-medium/src/paste/operations.js\":\"25b5672548968da2\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"8e04de3487f9216b\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"8c7650c5b496b29e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"10e9374674a5f23e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"66b2d40d95b4fa9a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"701360b8a2e27188\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"90c447127b027161\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"41c9fa024536f4ac\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9bc65f4f8e964bf1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"8eef71ac873a6e9e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"e0b4b0fd4d10cd31\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"6fabd3ef31d0c53f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"d708367510fa923d\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"4aa485596a6a8f01\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5693e7bad2748a11\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"ec3e80420d0198c3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"682fdddb8d3180ad\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"8429c7da1c2bafcf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"53c113372c565625\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"e342b975bad074f5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"9a12c1c810666981\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"70f8a3f8a72225d0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"afc1b73d554b39a2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"906c474e42071822\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"d6b510eea7cefd66\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"77ef67107e3d39f2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"d0332fade84ca967\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"cf09e9a7839d2066\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"067d938032a64f6e\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"334555a5be805929\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"8260196b8894e8bd\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"e643c4db1e11a3a6\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"f985b4184e10fc48\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"a21fcadedaf541a2\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"7dba50e4f7e0d6be\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"8f584479f7abd1b2\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"ece21efe002a8874\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"34046b1236478ec8\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"76ea4ee6afb6f3c1\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ff9c71c09b4fb5e1\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"ed551f092af6722b\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"47e2cfb6472be62c\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"023d3bc82fd6043b\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"da28e0a7862367ca\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"1206e90727e47a36\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"2e95f7de166f0653\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"11899e04c6f61922\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"bf8a5d93d3927122\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"df74d09159ef1dc0\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"4fa35a0bf02d0242\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"ecdca40b3832e604\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"133da84d91b0e6ae\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"b9dd0d673dc7cd8a\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"77431e9126c1fce3\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"3912f635de3d0fc0\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"1117487210043f53\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"082861eff1755a1a\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"dea78e0ee6ae877e\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"fce1ed5eff3a7f58\",\"/knowledge-medium/src/plugins/alias/index.js\":\"c98f99918e60aaaa\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"be3e912c25ae9964\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"6b95894c06b4c5a8\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"a1212b72102e33be\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"954db7817537730b\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"c67df48a5d56eb54\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"5fe3e5907e0db88b\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"4baab5d52aaa32f4\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"087bfe8c8d2b9c11\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"1a713ac2296cb979\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"346b2528a687ad1c\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"98d2914583b74ef7\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"ca8d06261c944393\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"85150fa11cf9f310\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"d590512cd83d141f\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"17ea16278cc71900\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"270b1090c0b4e4fc\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"28200418322b93f9\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"4624ef780fb7bda1\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"7cdd1d4c6aadc1d9\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"449ed9421b3131df\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"85e898051351e975\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"7ee663f8343cf54c\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"e2bdfbcd15bcbd05\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"c4a500b86c87bdb2\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"f8cc3b2cda790363\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"bb421f468769d5d4\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"44e50fc30b23dfb0\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"26386ee389272c99\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"d309b9b0ec2669ed\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"544ea3a04346b69e\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"3b1e737c845866b5\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"4ad07b279f9b0121\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"0edf8f4aaba32de5\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"0af500799d3581d5\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"3a1102026edf8ab7\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"e4d1ef589b90b12c\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"c8a838477a54bb7b\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"661d29f2177ad25d\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"77ead6b9c60069d2\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"37ea10b29d8fee14\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"57072f2f3b78909c\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"c0dbb152760a735a\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"e2a99125d0850d91\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"894b465b1b856fd2\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"b68b24b9cba666a5\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"f3bbfb8643f628dd\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"338f9efc03bfe474\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"d5dfcbc695ccffa3\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"ea357e655c8f058e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"7c9572977e5f2734\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"105e86a0ef388cff\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"5c4e0847eda184b7\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"226c75a0ea594e10\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"b1607a19349890ec\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"1b75110bda1378dd\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"2c70ba0e15e80f78\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"b6db5a9ad964d746\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"0930c7ff4fac16f9\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"cbe3a068a75a4842\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"3ec74237e518edd9\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"1aa5ce703704baf7\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"461afc0fdb7578c3\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"956b110f4dff18da\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"dead7e63d4d59be4\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"6065068543c3cc7e\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"ab13e07f56b22d4d\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"37fbd642c01f2bbc\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"a7bea40b5acda394\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"dbca1a760e2db5a8\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"cf85e0720d7b9905\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"8248d2d476bf202a\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"ba53471b392dbebb\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"cb48b04e2b0317dd\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"80480460a0c695c5\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"419b34395451d516\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"a9bcf70bef5ee5ee\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"746a58af60154cf4\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"aed6f03f749a6c6e\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"55769fd4b89ea0b5\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"467a5a456a24964b\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"60aead7c63b04b65\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"bfab2050b9253243\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"f9995947fdcec1fa\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"1eb68df7f40c065e\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"c9e0d0380cf3b504\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"6a47364b8745b25f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"4f04c47a29430841\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"0886970fbfe56be7\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"1c231790bacfadd4\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"c4f773a546e8d64b\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"89f53cfd5de10c3a\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"2632d0b07cd08e43\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"0ccd3e6b1eadada7\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"b9917c188983a374\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d015271b1790937e\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"203f41e13bb42160\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"726620879a97f172\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"a54db9a0b01372ee\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"9639b7d500892814\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"58670e4c55169a74\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"e7662f1cedd8e8c1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"bf08173dfa02c201\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"e5be1292e5da1ae7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"955b2906707d4cd4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"7bb5a6fd74eeb608\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"041d038ede4c838a\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"3f249d042b3670b3\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"fdadd1bfa59cbfca\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"1ea3c19b3a522318\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"11064fcd0c6b2851\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"78dc78bd1d9752e9\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"504cd2f4bcc6046b\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"82f468813bb9b387\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"35df26e8ab31138d\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"fcef16891b94a4f6\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"311f0d490d26a7be\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"9aa79034e3915047\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"9f557107fe23b292\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"e94ff94e6838ec1e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"6acb51b6473244c3\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"53288f4758930d44\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"fe3a91c555ee8949\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"123d906f97fcf5a9\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"c3cbda6cceb18cfe\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"0f6af225aad1f5e0\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"22d596522cb0e839\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"10f0513cc9a371de\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"fdb617f06e4ff5aa\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"479d91b4d6c21184\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"83032dec3376d4ee\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"686eabb070261872\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"fcc925f15588783a\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"8aef03eedf5e1d94\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"cf48f2db3fe78f26\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"e5a5914f730f49aa\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"0a18d6b8ff23921b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"aed5da3c6cd4ce87\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"9ee004a834c55730\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"32b44d17e3999888\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"bd48738edb952791\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6694cfaf69f230f1\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"e29d85bd2a9f013a\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"4db6a44f21eaf183\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"bc39c817f2d2c295\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"ffc1d0a035d02ca6\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"cab17adca2de62a8\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"7c613de393550c8c\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"32b1c0537f0fe596\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"8f7defc42d56ecb1\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"7ad2306215166b30\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"195edf9ce508beb0\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"18accc567e134fb0\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"3a35eb96ecea2590\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"125fe3d0e1a463c9\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"2efe630a4d59c08a\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a9876ef9f10bcfeb\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"9d4d78c752db7edf\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"61fccdb454ff72df\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"a601742086e9a91c\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"0ef613ab33a31998\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"4bfffeffd4ef334b\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"6fb5cc989f652383\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"d48222187cb43360\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"f3373a2a6731a015\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"8c3f043d5ab0a350\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"2440677a9f430110\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"b1e73f1f80c42d99\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"04064b532f5bb8de\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"be934ccce0bbc251\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"68ba9ea8496fae16\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"aa3b0b688afe5167\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"606a5b013b8860e0\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"fdff137168e7ea5b\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"4e253a0ef1bbfc4d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"5b0459a1ccd4fd58\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"e9ee6351f5d44ebc\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"ba92655063b6c79e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"4b9cd84bc4e91074\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1d429da6d8ddd781\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"181fd9844859d8ad\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"93fd496cb45650cb\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"da2380c418ce59af\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"f8aa66418efa1568\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"a160615d1c3a0f6d\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"56b06859f4c2c5c5\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"f1489940e821019c\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"f3c79791301f5121\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"787cf52bddad271c\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"a9f6988afe8fafbc\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"b90c2006820a7ace\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"93d96a0754624273\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"e66e34519ea311a6\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"02da9cf29ee6f967\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"3b7bf60b91096960\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"600bdb449366aff5\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"ac5cedd0f59e6daf\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"94145fba578940cf\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a2e14ea8bf94d650\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"d41fda0f6b94c63f\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"ed669acb8d73177d\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"04277833f374257c\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"81474d09deb58710\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"95af8c6ca6847b8c\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"1fe1059e07e14b38\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"516aae5583df5c26\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"feeb8ef2e43c5cb7\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"89643f115b396153\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"363b0892df6ff708\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"1a20d8d358a0ff70\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"32cde8200eeb059e\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"e064bf1ef459cb6c\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"c9f70d9eda4f20ab\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"e0729b894eea015d\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"09bec6ad33d76795\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"0366502022486be1\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"405a72d57e6c8722\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"527af34da4c06e0d\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"39a9e7ccbbe0a6da\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"e5b68b23119f17fc\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"2eb3241bed23c4a2\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"9fa68af73be8fb99\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"ed9242cb51c2a822\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"b81e0e4a1f0415e8\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"f3cef24209c4d413\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"de8edfd9375776be\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"c50f37a13a387f1b\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"972264ab9effa705\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"32e1c14485374220\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"5d218421e8b15452\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"0bf8d2fbeac8c5cb\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"37eb2d096458c4e4\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"6277f63b5666e94f\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"507b2025782589d3\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"669f0d9714b553c5\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"af3d3130ddd486e5\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"0a8554c154caaaba\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"dac25565538a1861\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"c975955745cd0b47\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"5de7e8b4b6bd96c8\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"b91a1d2f5d538a60\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"d39d8f0847af30ce\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"49a6f6c52a94eb29\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"effb901448f9bd08\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"e51bcdbab9fd41bb\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"e849df4b8ab4f217\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"5f76d5bbda4426ab\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"f81b532f5751b6ad\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"612411d5fc3714b7\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"987193dc76f34b4a\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"143046aab65d7016\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"c86490f909eed2f0\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"8bb77d57338901c1\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"00f03d1e83020c4d\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"a82830920fc3c1f6\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"e902d13d0a129747\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"0f0fabc856a41b90\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"afd4d46fc6acf85e\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"19686fa77481c7c0\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"245202a2e7c7e7e9\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"03c3217aa9fecc48\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"4aa8dd1e3b87a3be\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"30c6784dbf5c8082\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"4ec5ecad771d25e8\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"e81b96a5093f9d5b\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"f11baa7c892a49a8\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"6147700846c2eb17\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"f2deb69aacc06ff3\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"9636be0724af7597\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"d83d02cff6718af7\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"5ee1930cf092da09\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"b8f6afc8d6113064\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"f01988f8fa0cee32\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"40404bfa0c665294\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"8fc27f43f3be2806\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"c58ea4b307ef8f93\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"4ac43e24337ee42b\",\"/knowledge-medium/src/plugins/geo/index.js\":\"95f39f3f16d0f0bc\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"e3af2a987aaa14de\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"df6612d78ae01220\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"16157f1276f58073\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"a047dd7aff14e785\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"9acc83a49dd91261\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"63e7e642279fa701\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"9897f72be20ac5f0\",\"/knowledge-medium/src/plugins/geo/query.js\":\"02d4e1808ffd4351\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"5188535245b3bbdb\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"e4941e10d11af3f8\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"b4e1b1daf64e7d46\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d4c188f77e0fc350\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"4c81a8befff3a405\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"435f3adb0a23bfcb\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"68c833d0bd9c7aee\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"e25688415b29b1cf\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"14491e0404b2dc93\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a5d29bae6146964b\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"19c516f2c3dadcc7\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"9a2a9c015040ab54\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"ea66e7b0fa8b7f40\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"7e022837269620bf\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"9d6e4ef7a2ea4cae\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"a52bcf388dee610b\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"30ae5cda3545d5af\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"7316351ae090db17\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"f6dfdcc2f1fad390\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"476acb587cc784e0\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"a090fb8079824eef\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"fb69c8d9654ff87c\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"7b5bcaf1ccc2f2ab\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"65c60a21a7f4dd41\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"3f3fc19d24815f74\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"cc393f57c13bd9b8\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"0167e230405a7357\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"30ae725d47aa8f00\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"daf4aac6d95d72b4\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"7a9933784841f6a3\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"fe979cfa78db851b\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"5043547999798a5c\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"62ecf6ab7b4c2311\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"e4da969c6241e57c\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"27901f9bfaa79d8d\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"4338ce113e2b6dd6\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"b1341169501cdcfc\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"d065339b879ee580\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"d793e639b213eaa0\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"d3da84afd186442a\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"8924cde630b8f71d\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"471e16f24d4f6dc3\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"7f372c2dc6654e9b\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"5ab50c0e1e5411b4\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"4327abb95bb8330e\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"a991699ab768dcef\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"f7fb3d326cec5d09\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"b887dea01b43261a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"4592ddf8888a9404\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"77a8245c867ed51e\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"64a8d5f783d861cc\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"ecb47901332ffa4c\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"4d2b23b6b1de9cdd\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"c3715d7f16943fcb\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"cb77e2e88eacc12b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"41a5fc42aa40c726\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"f826405c08a6e2d5\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"c9cfd453ab5f73da\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"314312b72b09edbf\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"0d887bc51fafad26\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"dc6ccd1a301efff3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"14719c258268a65c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"e096d6491ea5eea1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"212f2f473b295c86\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"236c7656a756aca9\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"e94a787ef9b77aff\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"9f544d34bcfd802d\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"bd21df719a7e82bd\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"dc820a96ecd620e3\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"26a4c4a06002d33f\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"2401a875903e0eab\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"a0424228aa9b5373\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"77fd5de635cf5f6c\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"302604e89cb1710c\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"91212f95f53d96b4\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"2883ab6f5830f3dd\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"0ed67a9fc5023617\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"b51ac7b25f9bcc2e\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"ca73c7d2ad2704fc\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"a1c4151f743245de\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"a106ad63a851a73d\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"3c351e2bf0e2ec2f\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"e4941d1c72d9aa67\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"ee8bbdc0b0e1ce20\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"8ff0440b4fb39a2c\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"9923e8f6f439efbe\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"4c51c1163138d8f9\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"f89dd7e7b046b888\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"ca7c7d8725284394\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"c8bdd0f5af173820\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"23d606bc08a2af6c\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"1c6440bd7bb06717\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"4225f3bec24f8eb2\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"f308d811b9186a54\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"a299401f784cec4e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"5ac2f4a47b51e62a\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"2d568d820e009177\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"0f3dfb802a82180e\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"92946c39d0010d84\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"d728c2a23a45be1e\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"cb8ae2a7695c329c\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"ef921b4aed51b157\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"b986c8e70bbfcb8b\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"d365a80c83ff5f19\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ea5ea5a5e0314114\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"233577fd49da6d5a\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"ed576b4a8d5c6b59\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"137e25364439d63f\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"c1a0c2c36de32005\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"6619e2ab6729c9c6\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"80ded9023374ea1c\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"4536f32f86933969\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"1f5584393c07e72c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"0033d5acca38c2ee\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"1fe6008a58227113\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"6a4ab6d069dcf375\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"2810468b00d47cd9\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2a6380a31589b2f8\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"31d757852a234569\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"40c3caa2429992aa\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"0274ce4dfbebf430\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"021d37c7d3c83cf0\",\"/knowledge-medium/src/plugins/recents/index.js\":\"a03ad72b4ef64aa0\",\"/knowledge-medium/src/plugins/recents/target.js\":\"d06572755377134a\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"8c02a64ffcbb0267\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"150e0fef08db90d5\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"4b4051b2e2abcd37\",\"/knowledge-medium/src/plugins/references/index.js\":\"74d976d1bfdfb9c6\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"5e248d55bf4c9bd9\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"67b2b68ada10b541\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"c7e9010797ecf295\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"189cc1b946198fc6\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"9b61dcd3bb8ca9a8\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"72828e275f214a48\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"9fbb38e675bef141\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"02895152d8ae0f53\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"38ba0bc554b2848a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"38a155daa28e1fe8\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"41c8c0de661597e3\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"852e8f0c3667e6a9\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"286320b58c84459f\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"a402f8b70debcde1\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"58aa69d153a33835\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"dad93e77caece301\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"862840ef602e9005\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"b12ea52133955614\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"ffc67be79a0b5638\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"1084fd03204375d9\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"0f1089e988a1343e\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"152f3e88cf760c9f\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"6b6b46dca1e3877d\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"c5ab5a391c78273a\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"dddabe19e5567fec\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"aa02fe730a3ea7d7\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"7dfc608691136a35\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"850db7c9b9579e2c\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"da06518a43299dbd\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"778aa85613a573f2\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"0f18ac18d7d81be5\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"0c4ec7567818cb81\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"e8ceb36e867dc911\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"e316f2bcbae118d2\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"6c7afa7298a25bd5\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"c2a366a937433a12\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"ddaca1a2f0f34e9e\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"07e638d0773de85b\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"3e1351a6158f0850\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"695c0d89a3834f6f\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"408ddf9cef7dda72\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"b651e8de6dc2355d\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"cc6c83f9f143603e\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"2956b7c6609b8596\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"8e6fd97937ccf045\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"60d6225e885e156e\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"4e96e845551d9392\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"5f9f6fa2a08f1639\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"ebd6fd7435925002\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"09e70b5b97f7e441\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"11cb6f77acc56fe2\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"0364a121f0c9b7c5\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"1b7fcf0273aca4dd\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"ff27b5c0fdc8ec53\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"49b6b7b447ee28e1\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"f9346cb3a02e3436\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"6f7f13bdd4a9f73e\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"5bf4c75e40cf845e\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"2dcfd912189018da\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"963b925ab5cfadc8\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"a995b05f1f31de29\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"45b8110518ed7651\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"c018cd62d1ae73f2\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"652dc9494213c117\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"e06c9e9d2d393562\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"44973757fea8b040\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"b5c18fff9455e1c9\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"862385f054890e5d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"6481875730137c8c\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"5386683bdba83c38\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"ec7871fbcfe519ea\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"cc3d9215255f0f63\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"3472a0d8f585bc89\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"976e8712071ca68b\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"b1df37948a2c13a6\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"9b0ff3ff6da15acd\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"73c17fefdb294f06\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"2819e5cab8d41fa0\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"8082024ab6f12017\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"fa66cdc4512bf31d\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"98988d637fb226ac\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"b41387484dedcb86\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"f0cd2ca1ca266bba\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"1ac17ff15437908c\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"813336b77c5ebe92\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"334dae1200dadec9\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"5b4141c29d220e1e\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"3feecf6f53f1b1de\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"39d6d6dbdd2f2a55\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"63c6ee8cf68da3a9\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"0a33b2c97c43fc51\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"05cfebe729b9cd3a\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"10d877f2dfa3548f\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"5c073d333e45dcab\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"abcd3e74455b6e0b\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"c4b9fdd263894500\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"22b41fe5fbc0d18c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"603b217324de04b0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"a65510159ab63bdb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"8e5c118964ee307d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"9154f37c2b5b4dad\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"21ff9beccdb89be7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"55ae2d8b1b51c1ec\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a75c087b3925fcf1\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"d1523ae07a7b12c6\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"c24e9a9dc45835ae\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"5c13c6dc97487e8b\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b45bf812860307c4\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"e971cb026b644e01\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"abc4ef60fd9b4e2f\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"0ee16c085f65888a\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"8fa9e7488151314a\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"1bc1ee21763b46b7\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"19101bbfd49a76ce\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"57ccaef9a43de833\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"73273dcf7f35a50e\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"adb9c99103061a67\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"77aa6eb6517bc7dd\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"82c75cee25988502\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"944e4e31f4c68115\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"1488846862cf42ae\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"eacf563e66c6c30d\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"409bcb99e866519f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"d4612f634dc8448b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"31e272226db58939\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"ba0dbf2c303f65e6\",\"/knowledge-medium/src/plugins/tables/model.js\":\"5c3da15fcfcd0108\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d87cb24b16faef9e\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"3c86b38f45052331\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"83c1a1155e1f8f2f\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"1b00aa7b89792d00\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"79af90fde10535e3\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"9cc0e5aa3b69b795\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"eaef26c4e0d7af1b\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"1378e866dd5c25c6\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"3fefd7530223e3c3\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"11a9375f83205c64\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"ff491d9653a7fa8b\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"8a48bb2c4b131dbb\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"3e0165f858a65449\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"a56405a159b2dae6\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"8a2c218e63849a11\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"de63b7c11f6c0678\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"10cd867ff8e6ca9d\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"3643387ab52701c2\",\"/knowledge-medium/src/plugins/todo/index.js\":\"39ae4db2b5a860d8\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"7020ccc64b5f3586\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0ec3a0293ffda549\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"4c3f915ac5ec159c\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"f9f63b95405a3854\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"1112c85a9590a07d\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"e2650448c3566d02\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"69596723623a551f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"4a235e30d622c9b1\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"50923ea6829cae97\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"b070cde6cfb0fa3e\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"e80fb88de15fea96\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"c8bc367e31f0f452\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"1ec28391cd052c6a\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"d3ef9d210404ab60\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"ebaeeb6effbdc25f\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"356e37a4812b25bc\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"aae524fab30ab118\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"946c366034736fef\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"8a9d645b646f0f2f\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"329c93152773a338\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"243b9b12ff2eb444\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"55100b0d96c11d3c\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"69ac219a7110d346\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"8eeb9656b03e7e4d\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"db24d28e93c3abaf\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"4a897030dc0e568c\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"febe042db9a01f89\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"64b7c9ceba20e8fe\",\"/knowledge-medium/src/registerServiceWorker.js\":\"6c08a00c537be62b\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"021d82d5bb54ad57\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"613d43a98c03335c\",\"/knowledge-medium/src/services/authStorage.js\":\"a20eee1597ed8a34\",\"/knowledge-medium/src/services/powersync.js\":\"f5ae25496299dbc1\",\"/knowledge-medium/src/services/supabase.js\":\"60599ec5234d21de\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"8449ec7c63e3d1a1\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"a411ad5e67c7013e\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"ad72ba67dc8c9427\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"b7b27a85dc89b975\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"6178acd002f7aa98\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"6a78ec3063860640\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"47ee3a35afd46b9e\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"52f4a94d4754809f\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"21b9c1a526e4b85e\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"e328dbeb7d10f2b9\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"23b12f178f145e13\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"fc015c8ae0e78344\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"722a4f0a73ffa1ef\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"22388472601ad65f\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"92c465c5e27046c4\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"fb312a4be7838b0d\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"461a9c58a56951fd\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b8f328a3a733cb8b\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"09f3fb323c8e67bc\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"ec0a48734524c4e0\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"52ed21b8a1ea8a89\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"2ef86ac86e08b6c8\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6dc8e852e5a15c08\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"15d78f7b68925954\",\"/knowledge-medium/src/shortcuts/types.js\":\"6839c63e85f578cd\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"20ebae1a98a66787\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"651acb8d15550536\",\"/knowledge-medium/src/shortcuts/utils.js\":\"a52b8a820562d41f\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"49a33ff932206469\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"be58f99a820bc18d\",\"/knowledge-medium/src/sync/byteTransform.js\":\"2e6486377d0854ca\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"ef7fb2d629b93d5c\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"c620fce5e03f85bd\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"5c9b43776a390e21\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"81224732304888ce\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"da5c1b434d7b538c\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"d33a03e29e42f9d0\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"894d3c43ce01f6c2\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"74c2d862fc606522\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"80ba99dc7534bd56\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"d42191e073961ae3\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"9dd7579a6318b1d2\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"8f0a745850a29d0f\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"641bb569a8a40361\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"130d2cfd2e31d628\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"90fd08ef83c1ac0d\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"b09eb20a93fd6f43\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"d430658f5c197ed3\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"4fe2c8c1f575fcd1\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"9d4eb3c2cd95089b\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"ea69cf558c25383c\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"5c2e835ff70f4815\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"2c2eceb893ab2978\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"123e780bced0a976\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"f4760328e2593d58\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"cf0a83b27576e9f8\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"9738f8ec82f31b1b\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"2ef48a08794689f8\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"cf6004b231b06ad9\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"5c4d952692cd37ea\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"36990e796afb4355\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"015b383289d74957\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"37e0e9c4e16a0ab7\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"7ca26531d01f7350\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"add600221ff68004\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"a4c6bc24a6f07d43\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"1e71dc4d9f557454\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"88503455c652f645\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"5eaf01f99269b2c2\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"f0a74c19a54831a8\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b8bfd4ff90de2025\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"64d94c2976d82094\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"506578c2cdedafbb\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"cc54742b626d5cad\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"28ecbdafbf8eb6f7\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"fb6698190e2ce264\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"c6c3b7314054786a\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"96bbfa5912cea064\",\"/knowledge-medium/src/sync/transform.js\":\"9535c9defbe50165\",\"/knowledge-medium/src/themeBootDefaults.js\":\"6458bd13b0da2d41\",\"/knowledge-medium/src/types.js\":\"56d86eef6fbd02da\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"482dae19158c89c9\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"dbd14092986ec071\",\"/knowledge-medium/src/utils/array.js\":\"61eecc283a141afc\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"01dc79de8871d2f3\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"2b802d8ee8ccf2cd\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"240ca9adb18df573\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"09ccdff9e9f97dc6\",\"/knowledge-medium/src/utils/callbackSet.js\":\"05aebd20f4c4519b\",\"/knowledge-medium/src/utils/clientId.js\":\"cc3556475ef0be54\",\"/knowledge-medium/src/utils/codemirror.js\":\"04a0f36e4da4ee74\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"7a3a475c8f03db46\",\"/knowledge-medium/src/utils/copy.js\":\"d34e137007d6f51e\",\"/knowledge-medium/src/utils/dailyPage.js\":\"aa64bbb301d13178\",\"/knowledge-medium/src/utils/dbForensics.js\":\"d205ea74353fc733\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"fc3c8ef73194add6\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"0ea65d30d100505f\",\"/knowledge-medium/src/utils/dialogs.js\":\"d9549429c773e625\",\"/knowledge-medium/src/utils/dom.js\":\"9570a6867e70821b\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"545a7ecc16c9372d\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"6db53ea1c91cff2a\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"5a6290090a1381fb\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"ff1433e961fa98f9\",\"/knowledge-medium/src/utils/flipSlide.js\":\"a7049243f3debb67\",\"/knowledge-medium/src/utils/fnv1a.js\":\"c5c85c4d8a3eeb6a\",\"/knowledge-medium/src/utils/formatBytes.js\":\"80f3110372a57b51\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"416c2d97bd2b7ee4\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"ff21d4a7e9b0cf6a\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"4a722d24e3a501ce\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"2edbad835ce7f814\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"8d6abcc68100f839\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"9ce8e15f4b67622b\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"07bdbf8d3e772327\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"be90d6aaf6966262\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"946acac72b4c2a47\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"c65921e8cca2ce77\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"93a5fddb05b17075\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"4acc09873ea35e45\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"c32ef858b88a3627\",\"/knowledge-medium/src/utils/markdownParser.js\":\"127e26def5bc6b82\",\"/knowledge-medium/src/utils/memoize.js\":\"c8dd9b1892c48d9b\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"d210f78df0f46e98\",\"/knowledge-medium/src/utils/nameList.js\":\"3e3a3a02f11d5089\",\"/knowledge-medium/src/utils/navigation.js\":\"09e6a964f1b13cac\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"660c5485af8699e4\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"15759072d7a2fd3d\",\"/knowledge-medium/src/utils/panelClearance.js\":\"bc215a2396cf2be0\",\"/knowledge-medium/src/utils/panelHistory.js\":\"fe8ad9b4b9036865\",\"/knowledge-medium/src/utils/panelLanes.js\":\"3c3cfd55f6e9399b\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"5ce0558bffa182e0\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"2ba200086d79b5b7\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"c42174c80da3cedc\",\"/knowledge-medium/src/utils/platform.js\":\"ecedd4d4cc09dbb5\",\"/knowledge-medium/src/utils/pluralize.js\":\"03204715b48dc888\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"8eb296805502453d\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"33d2a539c519f8d5\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"36974939c4fa2b55\",\"/knowledge-medium/src/utils/react.js\":\"8f13563d49cb2ab0\",\"/knowledge-medium/src/utils/relativeDate.js\":\"02b6a8d0ae27416c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"66c9c323cf21fde3\",\"/knowledge-medium/src/utils/renderScope.js\":\"cfa5d0dcd5509406\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"e2654f2a5311b2b3\",\"/knowledge-medium/src/utils/routing.js\":\"1648ffff4853c2cc\",\"/knowledge-medium/src/utils/safeMode.js\":\"a22c5a3b88237fdd\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"c61460cebeb2c3ee\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"f103f404d5e2e3a5\",\"/knowledge-medium/src/utils/selection.js\":\"7ab457ddb99666a2\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"299d945f9dd50429\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"301726b33d7248fc\",\"/knowledge-medium/src/utils/state.js\":\"b631c33750a3ce70\",\"/knowledge-medium/src/utils/string.js\":\"44725496d4802d15\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"9208e25778be06e2\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"e96903a047e6a957\",\"/knowledge-medium/src/utils/toast.js\":\"838c53495662f52d\",\"/knowledge-medium/src/utils/toggleStore.js\":\"ee7e1fcab9fd8435\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"4471b15c74e1426e\",\"/knowledge-medium/src/utils/userActivity.js\":\"a7697fdb81dffeac\",\"/knowledge-medium/src/utils/viewTransition.js\":\"410d75d568249c9f\",\"/knowledge-medium/src/utils/viewport.js\":\"cdea19b3c3a28be0\",\"/knowledge-medium/src/utils/webLock.js\":\"0821314a9225e08f\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"95b8356815e3b1e9\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"047253e39bce4b11\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"e0c0b3975205f044\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"f60c9158120b8478\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"0ab1af427de6257e\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"aecfbf2a69c19419\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"33921a65452b71e7\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"d393f411d9567387\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"2d47567db22899b1\",\"/knowledge-medium/src/vendor/react-dom.js\":\"369c544505d136c2\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"a24a3923d5380061\",\"/knowledge-medium/src/vendor/react.js\":\"896e3cc70d8eba14\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

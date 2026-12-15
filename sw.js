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
		buildId: "d7a35829bdb9-a1e64637",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"7c1a6f408ea6d28e\",\"/knowledge-medium/index.html\":\"7c1a6f408ea6d28e\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DQQ6lnSJ.js\":\"e0ffc33f6826471f\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"9e5d5f8dda60bf79\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-0hoyzI-i.js\":\"a198452c3655f4fd\",\"/knowledge-medium/chunks/FacadeVFS-3mhQibSq.js\":\"a2061dec84bff8f9\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Cle6I4GV.js\":\"7e7b9b6b9303300e\",\"/knowledge-medium/chunks/MemoryVFS-CMudAkzo.js\":\"8a35a5af741d958e\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CTJAylOk.js\":\"d03cc6605700e5ca\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CGM1e1l-.js\":\"0e7358d63a391da0\",\"/knowledge-medium/chunks/Preview-i4VQLtE9.js\":\"55ab65119cccd560\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-C5cTQPEd.js\":\"7eecd172898ddbf8\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-pxFaeL5S.js\":\"592a87e3c25e3e0d\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BqKOZCM7.js\":\"f3525a8e2cd3a28b\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-2BunvCwd.js\":\"090d4d67ad9a23ea\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BxZcuJ90.js\":\"5f688d16a46bd01e\",\"/knowledge-medium/chunks/react-CHAuuvgC.js\":\"e53c4595b50b81f6\",\"/knowledge-medium/chunks/react-CsigD7Jz.js\":\"87f32602868e7c9b\",\"/knowledge-medium/chunks/react-DPAdRj4g.js\":\"97058e45c217454f\",\"/knowledge-medium/chunks/react-DQBJ1RDk.js\":\"c33249e6174a1774\",\"/knowledge-medium/chunks/react-DmL0TuU1.js\":\"9912d09dde1a79ad\",\"/knowledge-medium/chunks/react-DpqjEuBY.js\":\"e4b87f1b7765e6ef\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-D13KDeys.js\":\"a61fb39fb283b220\",\"/knowledge-medium/chunks/react-dom-server.browser.production-C40RZe8o.js\":\"c5a001e77ef91365\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CV5rnQL5.js\":\"ff7b47d1763fdcb0\",\"/knowledge-medium/chunks/react-lmhEfwVf.js\":\"5dbf177f52b73298\",\"/knowledge-medium/chunks/server.browser-DRD_L8NA.js\":\"8ed9e8818d822d15\",\"/knowledge-medium/chunks/textarea-CiZmLh5s.js\":\"5850003bb21a1f08\",\"/knowledge-medium/chunks/ui-DmocxzlK.js\":\"8f0678e1076d5952\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"c3ecd2259e0c288f\",\"/knowledge-medium/src/appUpdate.js\":\"842543fd25a8a5eb\",\"/knowledge-medium/src/appVersion.js\":\"b372f9fe68af701a\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"ab999fc0fa01e9ef\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"01a079d57d07b78d\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"b25f5af8850d8099\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"6fc9608f777e9b96\",\"/knowledge-medium/src/components/BlockComponent.js\":\"8f6480cfc20b1e26\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"a69f0c9b05ea6cb2\",\"/knowledge-medium/src/components/BlockEditor.js\":\"f80c7f0545330080\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"e2063b0a31e5212d\",\"/knowledge-medium/src/components/BlockProperties.js\":\"0b2f67a12756183a\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"90450f530409438c\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"2e37295629b8797d\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"615bec7df8133b86\",\"/knowledge-medium/src/components/DividerHandle.js\":\"168158b87c11d9a1\",\"/knowledge-medium/src/components/DraftEditor.js\":\"540903f0077547b8\",\"/knowledge-medium/src/components/GutterPill.js\":\"ca78b9a5a83c4a71\",\"/knowledge-medium/src/components/Header.js\":\"9c3eb8016c60fe2c\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1ee59d59d4ddf8f9\",\"/knowledge-medium/src/components/Login.js\":\"6d6f4c685fd9c504\",\"/knowledge-medium/src/components/SourceReview.js\":\"ceca7b1773c2081a\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"baccd944240e7b86\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"8f9e6a19f7999777\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"396b736747e7b09b\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"3b8f4d37c33c25eb\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"7b06afdd669018f5\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"8590e5511ea0c35c\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"6c7045a4e1821f9b\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"5f05b33c5fac6cf2\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"0691a27cc5b54b2d\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"3448490634187af7\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"e13fc6187fa173e0\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"83fffe8aa9fbf0bf\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"b908471d7c127cbb\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"0fed8a97d8d79bc9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"3ddaea014219517a\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"25dccc6201a8b284\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"42e23debcc87c478\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"59a3987e5f99a17b\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"0d18b2df22115ac2\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"8ef80d3e2667fee7\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"09474d382c2b371b\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"63052df2555f9877\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"328cdc05c7056a55\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"1a7d145199eb3347\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"c1c35c533e5621bc\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"c4b6c5ce61c7604c\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"b018ad619cd25976\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"35147ad625d9a378\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"01af00951806d15a\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"470ca739f6a2cc69\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"3d9e742dae1f81f5\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"b227429068686277\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"d7ad0e0ef17d4ec4\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"4349d661a25affef\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"c434208fcd0cc4c3\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"65ebce124d1ae863\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"0167c2a2f9c0c7db\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"1977a128eabc1bb5\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"45d70d2993f4f0c3\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"9e1a5890d254f0b1\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"5715c7038230ce05\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"9c7ae689e5459353\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"496783f120ca893f\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"ffc3f95ac8ae0cb2\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"99c0c552d2245871\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"a6856cd360b13f76\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"3c5cd4bb8a21c778\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"4b3731b317d09f9e\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"1b5b00bd5d3d60ff\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"5c0fbfce4dfc33c7\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"600d053544f6d76f\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"3ac332b7c5491c1c\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"87b901be1a76c9c9\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"1966e9a1afab7a89\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b4c55dc49f9ef711\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"02a322e337362f93\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"49dd1c759128cff0\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"7206ec8a3c31848c\",\"/knowledge-medium/src/components/ui/button.js\":\"17e9c53ba53635ff\",\"/knowledge-medium/src/components/ui/card.js\":\"665b3fa7b004a41c\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"04d4ceb0b2da6a32\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"57716585f583ba54\",\"/knowledge-medium/src/components/ui/command.js\":\"0b47096a2511bb3c\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"2556d705ddcd90cf\",\"/knowledge-medium/src/components/ui/dialog.js\":\"495f466d8bbe6057\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"28e073db57b61a59\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"12b7b1624d79f535\",\"/knowledge-medium/src/components/ui/index.js\":\"e9676b57103c51c7\",\"/knowledge-medium/src/components/ui/input.js\":\"8dffe6bc5003480b\",\"/knowledge-medium/src/components/ui/kbd.js\":\"959d4e5da89f156b\",\"/knowledge-medium/src/components/ui/label.js\":\"6ac2b2e1b473a4f0\",\"/knowledge-medium/src/components/ui/textarea.js\":\"21e9ac44966f63d8\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"52bc017251211367\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"7a142dc14abd1a60\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"bbead252e07fd36c\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"b771b290d26f88c9\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"67831993fa108c66\",\"/knowledge-medium/src/components/util/error.js\":\"c31654bbca85f13c\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"296ed4b33ff15003\",\"/knowledge-medium/src/components/util/suspense.js\":\"c768f2e31664c079\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"56727f98b00e3a17\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"f697e2622de33bb0\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"6d83686b5c9b6b69\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"eb09b757b2ae8e8c\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"09dcd6d08b3ceeba\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"d94c7574fa6a63c2\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"8129a2c965e8efcf\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"f4801c58eb3bf3b3\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"ee97dca0def04b9e\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"131378830a3d729d\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"5ad31dc6aaff49f0\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"93e1da03ae80de0c\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"858dd5020941f1a1\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"6db63c83e41fe2a9\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"5ce47f62c4c689b4\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"cb413a93546992d7\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"78b981b8151ec837\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"4898accd154b6d4a\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"676163e0ddd5a18a\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"b1a8da8d342f25a5\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"0774dff99e695e43\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"42c1db20a5467704\",\"/knowledge-medium/src/context/block.js\":\"19aaa35b329ce117\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"11623a5e7ddc6b51\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"10542ff7493f6506\",\"/knowledge-medium/src/context/repo.js\":\"6b65b6e90a163727\",\"/knowledge-medium/src/data/aliasClaim.js\":\"cf58e52a95702c25\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"2cf0ed0168c0d954\",\"/knowledge-medium/src/data/api/blockData.js\":\"8e420c5762f097cc\",\"/knowledge-medium/src/data/api/blockType.js\":\"0322593c600d6dea\",\"/knowledge-medium/src/data/api/changeScope.js\":\"b25ec2d3b3b0bb32\",\"/knowledge-medium/src/data/api/codecs.js\":\"72c7fd5d21b567ab\",\"/knowledge-medium/src/data/api/derivedData.js\":\"a346b00113da88ea\",\"/knowledge-medium/src/data/api/errors.js\":\"d325aa49085984c6\",\"/knowledge-medium/src/data/api/events.js\":\"424d01aca7e5b15f\",\"/knowledge-medium/src/data/api/handle.js\":\"26498874dc320ca5\",\"/knowledge-medium/src/data/api/index.js\":\"5a48b79a4eb4359e\",\"/knowledge-medium/src/data/api/mutator.js\":\"75999c941db57d4f\",\"/knowledge-medium/src/data/api/processor.js\":\"4a5fcfe79c5c1d7c\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"59a66ae2e4aeddeb\",\"/knowledge-medium/src/data/api/query.js\":\"aa4010aac9aa418f\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"591507b97fd5bbe6\",\"/knowledge-medium/src/data/api/schema.js\":\"26498874dc320ca5\",\"/knowledge-medium/src/data/api/tx.js\":\"26498874dc320ca5\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"a20e851ef9d047d6\",\"/knowledge-medium/src/data/api/user.js\":\"1132c6a845b30084\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"690157af60ea440d\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"ad24e6da3c83dec0\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"8a23e903b30e19f2\",\"/knowledge-medium/src/data/block.js\":\"54702042e7d718c5\",\"/knowledge-medium/src/data/blockCache.js\":\"76aa2ed2ebcc9781\",\"/knowledge-medium/src/data/blockId.js\":\"0bf11d18ae73343c\",\"/knowledge-medium/src/data/blockLiveness.js\":\"bf92b011d1e90aef\",\"/knowledge-medium/src/data/blockMerge.js\":\"511938ef9b9a755e\",\"/knowledge-medium/src/data/blockSchema.js\":\"cd772d3affe5eec1\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"fda31cdee0711dbf\",\"/knowledge-medium/src/data/blockTypes.js\":\"538b20e64c10b464\",\"/knowledge-medium/src/data/childrenView.js\":\"db72269d532577b9\",\"/knowledge-medium/src/data/clientContext.js\":\"aaa02a94d562f359\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"cf23bd4dc196d14d\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"0ae0fc9bdec8d740\",\"/knowledge-medium/src/data/derivedIds.js\":\"f077cfc42a9ed11a\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"f1e6a44a4a7ecec9\",\"/knowledge-medium/src/data/facetBridge.js\":\"b936125f1321b491\",\"/knowledge-medium/src/data/facets.js\":\"b076bc29aabcaa88\",\"/knowledge-medium/src/data/globalState.js\":\"65293c02bb3d026f\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"5862dc03160b4f90\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"725ab12882e1ebc3\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"d37a56f0045a71e4\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"a41092b020a3987c\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"422f21e433676f1d\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"a7d21d191b374819\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"a96237d700f01cef\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"13d9b03c96afa5d5\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"97907b0e9551c953\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"1a67afd38c8dfb92\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"12d156017083fabc\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"456a37fa358484a3\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"73429725adef5a81\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"9604c7fd71a8d978\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"43c03c75140ad2d1\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"f564ca8a4e319dd4\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"e4289fed708e9c2d\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"f79ecd088eec76d2\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"61dd1801b51836d3\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"2625902c693606f3\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"85dc3bd4b84c8168\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"b2e7325b65a1ddfb\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"acb740a0310cd901\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"17cf329eb2f4d842\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"95c1c30609eac78c\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"6d1f18b22f4b9a0c\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"2e98e6e3550f7f22\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"8268071c07a81cd2\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"711f69e9b0719ea4\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"394f3f1a4b0a6b8c\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"4fa7d4b31c87df21\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"1e9fc7805c5f137e\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"ba99092e65286567\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"83231fa989c76c29\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"ee92b3534035fce6\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"67363e48b6f05ea5\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"70409397a3767eec\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9af7a48e9f51ab80\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"0088927199cd3ecd\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"036ff80a88bc6bbe\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"e4d780ef54a2ef83\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"28c9ff15db897396\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"e2f20d2b198d6687\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"1eae612229e59b8a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"cb348a76c3adf7b4\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"cde86338fab89f7d\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"766e167b8a13a46a\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"ad2598b8c0a1f4b5\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"e9ab3efe7af048e7\",\"/knowledge-medium/src/data/invalidation.js\":\"723312ab8d9c7494\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"138285c083dafda5\",\"/knowledge-medium/src/data/kernelPage.js\":\"53d6609a3495aa3e\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"34c0c8548037c049\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"7817c5c4ff30066f\",\"/knowledge-medium/src/data/localDbStorage.js\":\"830a67d8c4c8c6c0\",\"/knowledge-medium/src/data/localDbVfs.js\":\"af792c1e14b9a3ba\",\"/knowledge-medium/src/data/localSchema.js\":\"46b05febd847f298\",\"/knowledge-medium/src/data/maintenance.js\":\"b8207e8487cf3eb6\",\"/knowledge-medium/src/data/mergeProperties.js\":\"8acf3de9634b0c91\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"467ca6095a738f76\",\"/knowledge-medium/src/data/migrationsPage.js\":\"c46b8b97a0b07048\",\"/knowledge-medium/src/data/mutators.js\":\"6771875e049e299e\",\"/knowledge-medium/src/data/orderKey.js\":\"5837124ba37998ce\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"af00d9c39c55d86f\",\"/knowledge-medium/src/data/outlineSurface.js\":\"3606756c03669765\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"0570c20603a46702\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"14e060469190e162\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"b25ee674d814ec13\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"0daea2ea808d0192\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"afc654c8c06bc41b\",\"/knowledge-medium/src/data/properties.js\":\"1041ab540d42ee8b\",\"/knowledge-medium/src/data/propertiesPage.js\":\"9a20dda34b94a5dc\",\"/knowledge-medium/src/data/propertyChildren.js\":\"024c08ea14599c1e\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"f677ebddeec457af\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"d6ab3cb509218235\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"211dea8ee35be1ee\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"b797130e6ad8a5e4\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"a58ff33266eca0ed\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"787d87591c303195\",\"/knowledge-medium/src/data/propertySeeds.js\":\"23a5dd6d98617cf5\",\"/knowledge-medium/src/data/recentsPage.js\":\"c0e14171e3f0e278\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c112b2b5948cf9aa\",\"/knowledge-medium/src/data/referenceBlock.js\":\"a3931ec203022967\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"2e306bb22f3345fc\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"eefb89698a7da89b\",\"/knowledge-medium/src/data/repo.js\":\"a831eced49c4ec4e\",\"/knowledge-medium/src/data/repoProvider.js\":\"31b9c046c070cc5b\",\"/knowledge-medium/src/data/rowProperty.js\":\"e56674ed757d83de\",\"/knowledge-medium/src/data/searchFilter.js\":\"29019fccb516ed54\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"1396967fe4ee890c\",\"/knowledge-medium/src/data/stateBlocks.js\":\"030bfb86616d49d0\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"166af52e1b599294\",\"/knowledge-medium/src/data/structuralInsert.js\":\"98ccabc323c3b98f\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"67b57d3a6428eb7b\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"980db59cd977a5c8\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"785d4e345a4347fe\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"b6888866e93325eb\",\"/knowledge-medium/src/data/targets.js\":\"5d71af9c2b6e5387\",\"/knowledge-medium/src/data/typeColors.js\":\"d0c694f51a5688b8\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"7c418034e92da8aa\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"3879d5d20f3254d2\",\"/knowledge-medium/src/data/typeExtraction.js\":\"d0b12def4482a141\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"f8f729fd579d5cad\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"106ce7bab5a4a4e6\",\"/knowledge-medium/src/data/typeSeeds.js\":\"c2c3921ce238e5ff\",\"/knowledge-medium/src/data/typeTagger.js\":\"e15162544bf8ef3c\",\"/knowledge-medium/src/data/typedRecords.js\":\"d9a3a14f51d7f218\",\"/knowledge-medium/src/data/typesPage.js\":\"e8c4234d1217b70b\",\"/knowledge-medium/src/data/userPrefs.js\":\"566de59e4a2664b1\",\"/knowledge-medium/src/data/userSchemasService.js\":\"959b10d0b3d1037a\",\"/knowledge-medium/src/data/userTypesService.js\":\"577de7180800aa97\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"40030ed3459657f1\",\"/knowledge-medium/src/data/visibleChildren.js\":\"5bcc4bc7e44c7fb3\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"25c06c13337a57b8\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"01ed046d5ea7360e\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"571f8aa95cfcab3f\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"afd1b187d4c8e1ed\",\"/knowledge-medium/src/data/workspaces.js\":\"a7ad6184d3fd903e\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"72272b179bd13868\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"b25a27222814beaa\",\"/knowledge-medium/src/editor/atTrigger.js\":\"a5165c0a7c7e9af9\",\"/knowledge-medium/src/editor/autocomplete.js\":\"b5314d2f3588d37e\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"448924bf569d5024\",\"/knowledge-medium/src/editor/contentFlush.js\":\"39448246f2d24b73\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"0f160187d5b943e6\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"6fe26a9ef34a917a\",\"/knowledge-medium/src/editor/insertImage.js\":\"7300b5ef234baff6\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"ec9b250390f24606\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"9846db96244178bf\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"dacf49628833e8ce\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"994d883628c66117\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"7100445c4afe2260\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"65f200882b2209c3\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"fc563ee66d0c1b03\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"de76c9be613bc342\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"8f7258a823a7b0a8\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"0e49798c892301f3\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"0e78bcee67510221\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"dc5a890780e9e495\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"5dcf680615cd892c\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"eb487d6368faf88c\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"e1f10c318bd7dfd4\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"b51250b5988640a2\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"cfd051f7dc55e89a\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"be18ba85c355ed5b\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"ade72a34ab87fb2b\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"41e99a5a2aaba24f\",\"/knowledge-medium/src/extensions/core.js\":\"8bcc7bd717a8c62f\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"e6a14335a086e07d\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"9b461a6dc7a0650d\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"6fc3aaac1ccff444\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"3c380b75a171cc0e\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"220f3fe66e42ac77\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"40878040610cbabc\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"76097040bc55817a\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"f06190dd609eebb0\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"5ad621bb33ea261a\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"17a9e2cc7b4e47ba\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"b2384725f94dbeb1\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"e5937a533a41c0e7\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"c805072dc8995389\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"5b482116e0651a8c\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"246249aea76a3b13\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"ee9ffd7538e96d47\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"5c5094452c4d543a\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"2a0a137875930c6f\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"e7a25e2937d86d9c\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"b71902e3b8455997\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"d79223530e1feef0\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"afd5612902b3dce1\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"6f54616c5e860cc0\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"fec0047649438c26\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"56085724b70d894f\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"bbff9bfc600f6156\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"2054e0f1730fbd25\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"d063783e51c4f885\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"43c24318fbdd1f4b\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"8a2a4127930a6192\",\"/knowledge-medium/src/facets/facet.js\":\"ae0077098b9c214e\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"7828d25b5d3918f3\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"938de926be072e7b\",\"/knowledge-medium/src/facets/togglable.js\":\"35c2cf5496b9b5cb\",\"/knowledge-medium/src/facets/variantFacet.js\":\"b678cc999bacceb3\",\"/knowledge-medium/src/facets/verbFacet.js\":\"7473b5df656bd0ea\",\"/knowledge-medium/src/hooks/block.js\":\"ca6cfa04f905210b\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"b3a338c45463f39f\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"3978cf44e076ca47\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"a3e7f19023cee2eb\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"efde1ab33280b9a9\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"1c2f178a8335401e\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"855c83ed63446a8c\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"a22c719bc2ed5a38\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"e321efcf67e71f8d\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"5b0b377823987c11\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2a343ad340a003d8\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"9083f3bd211058b2\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"9628cdff3c9ee05d\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"807fccd2c099d65f\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"cf79b4ca7b69c730\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"9940ae258c3e7e67\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"a59c5114105a3372\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"d498a692c2fe09d3\",\"/knowledge-medium/src/lib/utils.js\":\"d298a4dea724f0f3\",\"/knowledge-medium/src/main.js\":\"43b2cda034c1a395\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"bf3ba3b56c5ef154\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"91b6b568eee5c24c\",\"/knowledge-medium/src/markdown/context.js\":\"69658d0f664e1d81\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"db8564255e061264\",\"/knowledge-medium/src/markdown/extensions.js\":\"07a5bab4dab8f708\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"504a870e5a6c3280\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"dbe09af7e2cf031a\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"e333120ce3b541ec\",\"/knowledge-medium/src/minimal-editor.js\":\"5edd049e66866b46\",\"/knowledge-medium/src/paste/armedCut.js\":\"3bc9973f5258c02a\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"487d572460014e7a\",\"/knowledge-medium/src/paste/clipboard.js\":\"e31358db0d5df79a\",\"/knowledge-medium/src/paste/decision.js\":\"f9976e5fcc295457\",\"/knowledge-medium/src/paste/operations.js\":\"a9cabef33c842fbc\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"484596b86481cc34\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"7a59b7b2edde47a4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0f136323d879ed04\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"34e9871c903c75e6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"d7bf9e89a54bf1df\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"eebe2a93400ed325\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"b7169c02daf0170e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"07659f203ec5b1ec\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"f30bb89826d359c4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1bfd9f9bf382ab8b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"3850ffcbda3c53f0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"27a5e423735499e9\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6a895fd1fa05826b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a10914c7c787bc67\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"1a6f92d608e389c4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"18de6e7a08e28ad5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"f60de1177921023f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"88d8dc340c33d89f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"5fcc34d95d182be7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"d26bff796c6b4d12\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"aa94d9fc82668e41\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"ce64bb3ad15b3d1a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"079e1fb82642ac40\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f677176d62f086b7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"6e2f962108b512a2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"5d38bbcfe9289d65\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e49df91830fb38b3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"5b411050179b7830\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"b084c44d4093006a\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"954f51a2fd7a71aa\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"58c9916a3953f1ed\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"20f2654460b36641\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"5ae926addabb5bad\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"450681c65d78e387\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"c89138b1f66ed014\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"9c0bb52e8612f9a8\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"635e793e3139718b\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"a97f9e022135f253\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ea0fca5ed453c8b6\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"5e4f73099d827e0f\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"3f83d7ac6661e91f\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"ab66ede5671c90dd\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"2117be385711d97c\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"adc4e3ac15f91270\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"afcc607d2a3976c0\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"3ae9fd91f6a2b87e\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"228126307cec0a5d\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"a7f33c4e61206f6e\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"ed622455935fd02a\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"24089690015596c5\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"d93c55f0f7ed362d\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"a4a5de52901ba20b\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"1e90c081ccb948f0\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"af98d13b2b71d78d\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"9653b0ba3a706ced\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"776a2272519e9e4e\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"53efd47424e15eb3\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"91edeca7d573a279\",\"/knowledge-medium/src/plugins/alias/index.js\":\"71ba229bc1d5104e\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"256e955df42d3045\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"efc5e47da2fda81b\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"2f0ffae5114a8165\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"ce34f042e19a26f2\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"6e00495c5bb43b2a\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"3bafa52d149a2a81\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"d770b6ea1e5ec8a6\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"99d0c8711613f6f1\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"c4e66a2ecd4a413b\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"51e473246cb46bd0\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"d317167972b0eb5a\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"53841985483ae249\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"7139d96e5f985690\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"bdf78ee182ecf379\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"1bf33e4ec27800f2\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"0b62abea2376783b\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"8cdde5fbfea8dbd5\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"6877f60827a53e97\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"1e5dc910069fc0ac\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"5e3c6029bf862d94\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"232168d60afa4f77\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"ab7ea5494e3ce85c\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"b142db5ee5b73aff\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"6d2fb4033ea610c4\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"9d0024e03cafc79d\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"f88e88ebfbaad5d3\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"9790527e27d6cadd\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"14fa22e2f1500353\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"4937595b9acd576c\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"20f7b8619e2a12f2\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"38e8e775c445dcf5\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"a2fb052425698e64\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"faef330b9281177a\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"7a6e261af5503a64\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"7e23c930ff64a759\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"4f6fe26d8ffd97f6\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"5bcf4a47e21d796e\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"65c51342e2c2570e\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"db06b892777772c1\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"b600f671d63daae6\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"6a93ffe9420651c2\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"f77759e55d5b9815\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"bc3c57bd098c74bc\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"0f6312c282130f76\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"564a136b6739b5b3\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"72c1f8e795fa4de8\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"39dc9b10a62fa788\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"3d001ad1da8b2b8f\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"543f85ef46069d93\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"b1cca85db0ee0e4c\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"a4926be542e8aef8\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"df533582fc735d59\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"0955b62b820db95d\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"5a2b40ded6c7020b\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"d64845750ef977c1\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"55ac14315c58cdaa\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"c7bc49b778f1aec2\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"22a5abd0f11c0626\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"980fceae425c603b\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"57209c5786e610ea\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"1993aac8cf555662\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"c66a04ec8c9617e4\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"b67274a3beb398e0\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"bb7435a45d005d0f\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"3122658e753214b8\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"7e2ebe35459209fa\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"c1ae729c4629e6ec\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"212b1f428b345d29\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"53b01d8f852b67de\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"c62d428d28293952\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"401ef28e962a1981\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"8ba208e6d22ce948\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"06967c1bc2e8844e\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"edc2047ef02b9244\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"304914df3195e7f2\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"bca03a1185b09dff\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"359e0edc5a8d1b5f\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"08205e5c69bdc3d0\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"ef2cde437b448485\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"f5906541cad7ab33\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"c1b0412aa937b071\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"2e55024cc8f1c610\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"35ab655c884a3abe\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"72dd967440dafc48\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"d3c202676924bd64\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"92eca3f887268f2e\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"911edf83b5e7f4f1\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5fa6168aa65d6727\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"1efcc11805564903\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"51e2f320623d078e\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"a62cebaea85224f5\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"6dcde0e41b896092\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"700996f21e9a8aef\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"db9ca875771a0117\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"8007764096d3c0fe\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"14621cb7862d0602\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"f6d9687e6a25a25e\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"6c9479188f7d5898\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"d1a2f04b63bb52d3\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"5a560449d127cc6f\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"9d5e5ff53cb999db\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7033d38600c21d17\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"028740154bb5da4d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"c9ca36590f9a99aa\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"b4d79ec151865d28\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"cec377ee1b02faf5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"567e5ac87e8f545a\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"aac96850da2e94c9\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"61b5da3095a13900\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"b8b4bbffe3d69966\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"13c3a5ba9fee07dc\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"d12e13c14d3374c6\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"fa851a6208b43a9b\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"2431a6612194b896\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"7161608d7ce6e2c4\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"bc2db41cd05313c5\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"dd93661aadf7a91b\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"1b3cf2d47779e58e\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"e5ceebe62a8ed145\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"88bd4178fcc75be7\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"f40d64e1460a66ab\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"1b016cc99a179bff\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"14188b2a0175ae08\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"64b463fd26331d89\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"99df131a5601b5b3\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"d51cb4c052668e75\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"712a361a2393e9cb\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"cc051be2c8ec5e02\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"ef09e81b708735ee\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"2ee30f9d3ee11fd0\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"2487a8df8ccfcb53\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"39ba51f4a03332d0\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"6a41636b96512891\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"6da864d098920cc2\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"ca38de9f24b9e7ef\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"7818b280d2fac778\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"61b4ab8ce44a2311\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d0524497d2d67f97\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"168242c3bbbc29ee\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"ec2779614e5a0dbc\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"64227fa9dcdd66bf\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"8f4589749761e60a\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"72508b50e3728adf\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"5a9e4d2abc67f6ad\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"e5f02674c80c4802\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"a110b358740b43bb\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"15a7cb706160105d\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"dda9b1b2ab7169ba\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"a1a9a7299d269d3a\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"2a9d21de726614db\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"27ec4984f5a32347\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"41dc5065bf6d329d\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"517efeea8dd28e21\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"71a9f28606056477\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"b4895f6b35246f49\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"de0e8b35cfdb914e\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"46b68e771ce8fe30\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"a275f8828d73ccfc\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"15abf771b20ce97e\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"1ac46a2a2ea984a8\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"b18c8032fbee3889\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"975dcb169738e76d\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"9df8d87fc175da8c\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"5e7efd644b920797\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"3f309082d40e16bc\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"c3e739f837444e31\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"fce4f101e3a60566\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"d5569e5abbbdc531\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"a1adf61c08d340a6\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"41670371cc2091d2\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"5f839d4dfaf283cd\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"89ec3f42955fdd8f\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"3d804b1f4f93f75f\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"cb30e5df17d989a0\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"c892eb975195437f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"fdb01e1c0155ed01\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"f9f527416e6c072e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"a1bb4b47691485b5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"4ae5920c2c115c58\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"00aea0a26689235a\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"00483d5cf421d5ef\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"8c71ef90c37776ef\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"48b8ba09f73776a1\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"0d9b8620723e1e83\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"a5912bd897cd6e71\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"1af86e83bd812d50\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"8c6ad30dd04c6ec5\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"67d56644c42ced7d\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"0015fb6c4fbc5ab6\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"31c7074b41f01657\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"c12d6e2552fceebd\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"3a54bdb262eccc21\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"70b0a2c2d27ee514\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"149c4fdf8cdb49c6\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"2aaf2fe28f97acf6\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"ee1fc3b6ae1433f2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"5dac2df7e0863e31\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"157216c3475cd1d5\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"9ebfa02133ed913b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"72719123830e23e7\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"01dd89c26a49518e\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"11d95cfaf6ce835b\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"a3dd4d0814855834\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"023c2b3d65ba88be\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"cc2ecce70e278294\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"d487be51c2ac49dc\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"86eb5f1638025cce\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"4727455dc0988bcf\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"dcc19cc257c7ff5d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"d33207f0105002a5\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"2b1ccbe3deb3d0e6\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"0136e3efbf71b92d\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ee29ee769587ec01\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"bcb1f4ac93d38f17\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"c6fed4f1c9413b16\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"461835b0c9f1bce3\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"1ebb49a51fb9d759\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"f94baa37291728fc\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"7a83cbed22256387\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"d4de850f3eecdef8\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"32d470f2e85e38f4\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"f19e08508945b4c6\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"5b6f21879d866f86\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"0afcdea7c69fbdbc\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"0de8d2bd8454e0dc\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"ae8b42ffbf83bed0\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"7ce42b01c32f2a21\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"029087bef72b2015\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"1494e2dde3200704\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"78404570bbfaf385\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"ef1f6c4cfb7b19de\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"16cc66817c14a194\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"aec69a98b6a3ac9d\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"6530081e48f95506\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"b0032dfb45aa01c4\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"2b186b95dd1ea4f3\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"54438e250c111b12\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"642c48631d835f89\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"5d9978de8baf338f\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"c9417916aae9fc4c\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"ec39a6786d0a7078\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"e182369673134fc5\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"30428a640f3b13f5\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"2db1ed231c324e1a\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"f8307f5ff88809d4\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"b1b811b1ef7a74c0\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"b82a0905c363990c\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"81212e49b505fe67\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"fdec953d1bb6a087\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"22c48593b35aeabb\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"b7ca334fad5a2fad\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"091e4587abac56ef\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"91629ec839f48be8\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"4103c5d145ef7d87\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"a2274074aa7c39ca\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"4bf507fd6e1e7b0b\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"84e2d1b9c9eb1e41\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"b0e7e3815a1b1d4e\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"0f4ecf95471842be\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"50dc84b3bd0dce9e\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"ef762bbdc3a24207\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"e5ca028334086097\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"941f18c6f4f61b9e\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"8db495fc224b125a\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"e477a9265103eb22\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"687034db51a50c7f\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"ae53e1b42ee49bd7\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"4f2bb7b5564b9a8c\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"8f24ad8a89ca2b8b\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"dc6bfb1ba0328f16\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"c870b9302236bddc\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"420ed6ec6054ff9e\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"85297c1167c278da\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"aa2880adad2ed721\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"963640fcc58d0bb8\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"549fb6dea563eb57\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"716fee82990003d0\",\"/knowledge-medium/src/plugins/geo/index.js\":\"bbb97aebb91dd707\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"aeda4d7faaf9b240\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"d7b1d676d0e31d86\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"67ea1816aa1cedc3\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"90defe935518b98f\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"4f481ae8b08d7cc2\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"adab1acbe8712151\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"1aec861d73bef928\",\"/knowledge-medium/src/plugins/geo/query.js\":\"b87b74ba8084714c\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"a2c05a553d513cc6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"30eba13d0b043a37\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ce787c05c00981c8\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"bf8cf4cf7ccf412a\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"92d55c5b81286252\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"55daafbf4e2052cd\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"76c2be942592d1e7\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"71d5273e00abe6a2\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"4a09bda2be0c2ad8\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"ac654de989c1bbe7\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"6a63a5c1ddf91df5\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"e7c8061699ce0332\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"f0ff41979c85570b\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"9b3aef2ec806efda\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"ca45edf01764d3c5\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"1f5bf276ccf3e40c\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"bf47434f8c38bc81\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"ec7ab192fe495cf2\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"bd9ea1b923fab6c0\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"78b3bd510c3ae9f5\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"c06f349063040f65\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"b35e30541935dfdb\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"8384ca48695a09e1\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"4cc89335a77c95fa\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"8ae1a616b5b38b08\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"662e4fa462e9c584\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"6c519dd007ce5524\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"5e5abcfb01100b56\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"57856299011c9824\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"ba326626f6529ca9\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"abc7a63f088d6a40\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"d6a15066d6c8432d\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"3783b66725caa06a\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"476c53a63d23ba2e\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"4b4deec1fe24c9f2\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"060e91c2038a2733\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"40a39aa12b63907f\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"060e5d4255745b92\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1f8d8dd301dee532\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"8ab85d14d2237984\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"1104d8b1302b033a\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"c006821f20ed56c1\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"db6fb3a9c29afa8b\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"d2195462de572434\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"24e754df829b4adc\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"e31ae9c13a43c258\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"eb04f609849494e9\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"7ea26cba8ed7ee97\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"0c959b1703d23a6f\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"df4ac9a6d6e75e0a\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"dec96ffa2485117a\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"4b2dd6c30b8ae72d\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"60a8290e3a378ed4\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"9232b84546c8556c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"0a66bfc86f23abae\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"043a67bc5cf4aa09\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9d627d593abf8360\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"baf9f332268f4a14\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"2d47fb786cb3fa60\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"e9584670d700d691\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"cbe3847383a6aba1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"371136a288064b81\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"7996647396b16a72\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"9eb868fb90fa2a0d\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"79e16448b43aa18a\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"acc2c7fd0be8ef2b\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"824d848d0157bc86\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"a87464dfaeb87c95\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"17b986ee948b5af0\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"a154251a7de71657\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"d08f0793bff62a87\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"c498f33cd0588447\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"b11571d3c46ba5ae\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"d35d177e2dd1ac4a\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"b083bf5d08f37742\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"90cf683aac7eae68\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"314f3383e6541ec0\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"f456fae7705021ee\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"6616b0df2da4e803\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"af5e16ac0dc9b84f\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b1be42690894b902\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"e18ddd83eda8ad5f\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"25bc31a91eb85c2f\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"5aa78c393e1eb3a4\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"16268079e08c9b31\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"0ea0463e12f36485\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"833fcb4ef1e56754\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"e2e239c15acebf84\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"3d59bb2b7bb18c67\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"fbde4f411083a958\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"810aea04e536dc62\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"7bd6eef89b264cf5\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"190bb44f982aaf37\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"53eb033b184ffc49\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"d0615e716b1676d2\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"903635b91a639f06\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"a1d3e42760c4129e\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"269c52f1d382ad61\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"0660b0f8892c6f30\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"f715f997020437f8\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9ec319aa665e4f7c\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"6c854b3c507dafa5\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"0762ed0e7e9144f0\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"b1494915fd432e8a\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"e3ed2dedc01b08bf\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"1fb2108917e87912\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"cebcc22593f63ef0\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"db8eaaafe9868b23\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"baf543b411bbf6e0\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"c3f93588f25aa0fc\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"fbe02416645c0c7b\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"92e4aab0adb42f5d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"f457a6f12fa7660a\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"53c7d2e643228c72\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"4356ffd6383c3109\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"4f0f41f462a52fec\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"4d34a7a3bf8533c2\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"36e826486cfc8b89\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"18e9475118f88e96\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"30343d83a34a3abf\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"8607e08bec98ac32\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"c42e6171770436c5\",\"/knowledge-medium/src/plugins/recents/index.js\":\"8a60af3d55ea8dd6\",\"/knowledge-medium/src/plugins/recents/target.js\":\"771475871fb6573d\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"f6a85ab15cb6ebf2\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"f24ae40f68be8a85\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"d9e5b958a31dd358\",\"/knowledge-medium/src/plugins/references/index.js\":\"358cc7d74541ca93\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"af2fb960ab75ccb6\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"61cc7a58fa9b3057\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"3a5fb5cd0cce054f\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"e22786df33776e20\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"8c0a107d78f6e3b3\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"c55bebd69ce37dfe\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"463c6433c7a997b4\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ebbf00ceec0dc0d2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"52dfb31bed1b4bcb\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"37a5196d6d10425f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f88e732173d0b88c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"652583fdbc0faa56\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"5aca542a6a274ed8\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"a93272d999287d24\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"9c415e41600093f8\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"94bbf7c5cbb4161c\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"7a6e6871769b5a66\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"6354ebaadd2763e8\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"2990481b6adc28d5\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"96743bbd71993b30\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"c8f2c9ffa1c43caa\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"51d05515637fa6c9\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"3e0a4e115a72c9bd\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"e47e432ab7937e31\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"7082e30115ddb21a\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"b6f6b5f995fc0cce\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"f3c8f158b144e411\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"6456151154c3f9d4\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"82aa3676bc9fd998\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"fc36053817b616ca\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"12b5e70da7b1c117\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"d8d256c4e788079a\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"6a2dfa9870b732bd\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"111afe6fbc79d763\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"6a4e85124d0dd2a3\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"ca6d1c07b648acb2\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"7a021e269e1dcf46\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"2d23a0cd4e3654c6\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"b21a75a5fa18e8fa\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"974cc3898c6e78d7\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"079169aa325c72bb\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"7000b53a38f2cdfb\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"cc716d8be0560ff0\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"d2fec80e8e779577\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"275b1cba0f078ab2\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"dd1b20b7e6eedd2b\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"76a88f9d727ed680\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"74c6c1a87cb04aa6\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"c37089f338fefa48\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"792b5fb7edafded1\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"43033b19f3cc9151\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"6d210aac9ee439e2\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"d6df08fd1566b95e\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"35aa9632fc5b8000\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c0e3f74c3e816c1e\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"82af467f3b9687b4\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"41f7f9275cd8fa37\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"3ef97c001d098940\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"04e609d36c4a5bbe\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"6bfbee855272dfe8\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"a8ee18ccfe598269\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"a491b6a07c9c8385\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"a4910bf690da7b20\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"f6375c200665f88d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2ffc2a4f6a58e1a7\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"ba2aa3a152e6573b\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"50527187ed1efcd8\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"3609cdf5b8dc53d3\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"2c38c7f5d0897337\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"ec4386c0f3dce5cb\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a720cfdf521563d6\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"5d78480c397ad4a4\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"286fa9f88280596d\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"7a515e8a83a90c61\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"9ba7973559ce7de2\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"f88f6b6d62a8b30e\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"c212304d0c879906\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"7b0c91844a36a19e\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"e4b0ecd6b4d6f1a9\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"9456b05874fa7bfa\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"6f946ade255c8cca\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"3f902204086fffeb\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"bc1c7dfc81f395ce\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"f39c81861d6c1966\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"04eb4736d6876923\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"ac3064188f248dcd\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"345aec49b24bb827\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"7efe2684f3165b8e\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"c0dfc5b447b4fe34\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"3c3d58675614b65e\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"3a76bf871637ab4c\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"2a6e64c68602ce64\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"0cd4f18293d5a357\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"ab0b5c5e0d5ef90e\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"fe6c7ea6f9e3cdba\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"5a707914c50e9100\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"5f8ca9118d56ab6d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"199fa696872623dd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"b2a29b10b5ed2d47\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"d208dd093ac408b6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"66a64b8990bf704d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"478846ac8942a9b4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ecf0e23daf3a3b4e\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"4d92010fe67153b7\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"c3e35814f12518a5\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"be7243a2a1853b92\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"ed82b586eff0ee0d\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"08672af0cea13d15\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"9dff750412d5c501\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"56ac22365b31f4cc\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"520d412ca41f8181\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"7e474ff8115308f8\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"58f840b710fa2a6d\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"70f8c3ba1976f5c4\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"ed0aab994249ad6e\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"21e9f3748287b0c7\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"cec49e093dc19ec7\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"81ea5405b079a16f\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"3a57ea8a4349d92d\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"8d8bb321c9dfb1b7\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"28c2c776dc3f05d4\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"bc8c712b9a65ba3e\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"e93b32fbf5b7e94a\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"cf6855f074a06455\",\"/knowledge-medium/src/plugins/tables/index.js\":\"b87bab8e95bcafef\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"5776d3b7f47ebddd\",\"/knowledge-medium/src/plugins/tables/model.js\":\"12e06bc21419b2be\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"107b3e0522d4345e\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"bb829aa795597bdf\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"10c69fff471ae09c\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"f139cf6c01144aa4\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"7103f191eb0eb235\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"1e14b24a2b3dcfec\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"98e27f01523fd5ac\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"a370dc6c54ba0c65\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"10535e23ae4b6d3d\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"423e808de9ec867e\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"8ed676d60fe478ed\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"534997ec6099f846\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"e90d934f3736f6be\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"9f79b3b374941aaa\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"ae4a16590793015d\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"1f018916e942f17e\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"837e414928a0245f\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"61044bec11f3288a\",\"/knowledge-medium/src/plugins/todo/index.js\":\"43d540732dbf6dc2\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"3e92bb0aa6de888c\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"57a22c6fc3eca633\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"7370ca0ef23a885b\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"6a3a0d73a75c2b33\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"d04fd872458225f6\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"d0fb21e5cad05433\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"1dd2546950148d84\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"1f924381dba4bf15\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"16a32dc5ed5758c8\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"2b437fc7ea65b503\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"a7df16b0ee061efe\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"e89f3fe3a0d3a4c3\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"71af78206595e825\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"129d2ee200a2d2c1\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"fcab1370a9aa8fa6\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"4976572b870221b2\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"8fc1ff3a9ac69ebc\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"2a161b995ec6436d\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"01b219d83bc42533\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"1743afe358b36fe7\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"6b3fe77dfb7ecd7f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"0774e0fa4497d817\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"e6d2f2229855293b\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"6fa8f6157ee84165\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"5a825730483e51cf\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"efe263914a74ce0b\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"1aafde68e80b0111\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"f8c4ee406c2e3618\",\"/knowledge-medium/src/registerServiceWorker.js\":\"86521a3672ac8585\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"265c425bb4a01c0c\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"15a620c4d9232b9d\",\"/knowledge-medium/src/services/authStorage.js\":\"03fff3943c9fbdc4\",\"/knowledge-medium/src/services/powersync.js\":\"5c4cb63004c367fe\",\"/knowledge-medium/src/services/supabase.js\":\"99128547d31df544\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"f1a6110c17ff68b2\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"6ca53de28a5e59f7\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"6fc7daff5fd274d8\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"8dbae7882726ad73\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"d2575cb959d0c0bd\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"91c64c2b78f871cb\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"c37b1ba0a11aef1c\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"17a8f9e59413169d\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"8cc637b5f8ced84c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"61675ebee3d95355\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"6d15f4b2bb40ece8\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"43902f8021173dc1\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"5546c4d3dfe4eabc\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"3d98f56c59137c9a\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"ba75d3e3e56399a5\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"6a9031db69589755\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"0bb7f9583ccc25bd\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"dc00fd651c8337af\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"c4ee461ed32fef62\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"770b2da81c05c869\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"92d3431b271e0c38\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"82533f3177c8ecdc\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"765f91f7d69fc707\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"f8fed586a72139dd\",\"/knowledge-medium/src/shortcuts/types.js\":\"5625d3b1f09db669\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"aee7bab0c9e26b2e\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"8ff984d24cb1568c\",\"/knowledge-medium/src/shortcuts/utils.js\":\"92bc9f5bf85cb389\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"a81518a056abad0b\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"b4a82fc360cde675\",\"/knowledge-medium/src/sync/byteTransform.js\":\"bf4666ff570ff5cf\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"8955436cc88f3178\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"3cbabffa40bef61f\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"025b3b82523d51ff\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"32ca3f3483d82726\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"1b708b47c24877d0\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"fa387aebf6b845fa\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"eb9ecdf694c4a4cf\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"5d3d4863176e076f\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"bee8b251c1c16f9a\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"1c397e9a6c8709c8\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"00a9c2839aaeba60\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ff4f1768af4aa8fb\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"a9da212eaa804270\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"f914073923905576\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"fd4f493796f86a0d\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"05339fd00c876cf9\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"48027bbd4663b071\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f8d1d71bde5a8f85\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"5ebfc955c4cca1f6\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"5a94a291404c1a03\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"16d7ebbfff7f73f1\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"f0184606c94ea894\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"ff4af1d1f9ca2d2a\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"42fb5afbd6342c9d\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"6fd585c50b8b3d83\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"a25014f7a962c3f0\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"c12833a89e6beb81\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"a10ffd3ffb8aadd1\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"6e1364ed612cfdac\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"7060e0ee2d4a2f06\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"607232813950f5b0\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"9e69d62150ee2c4e\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"a5cb8718c6c049f8\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"4ced8211fec50c24\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"e709a45319679032\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"374a3e26ba5e7b6d\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ece328ba622f018c\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"e63a5145549c7d68\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"20ffdda2b88db72b\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"8e1d3211c2958d9f\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"6ecf6185e373ae19\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"d56b18deb33ca462\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"0c4030b7210f643b\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"fabb839441612921\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"34d5fb3a2c7affa0\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"20bf456f7e4e37a9\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"566dcdae4dd5c2aa\",\"/knowledge-medium/src/sync/transform.js\":\"685ece1932cb4f33\",\"/knowledge-medium/src/themeBootDefaults.js\":\"4e380620189741fa\",\"/knowledge-medium/src/types.js\":\"e2adf01707558a97\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"92808195da4ac345\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"f46cbe19023c0f6f\",\"/knowledge-medium/src/utils/array.js\":\"121329aa119bdbf8\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"b8bf48af08d6e2ef\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"dcb3ed3290547929\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"d071bdadde00800c\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"485b542e8ee1e050\",\"/knowledge-medium/src/utils/callbackSet.js\":\"5d97c3c507dbd548\",\"/knowledge-medium/src/utils/clientId.js\":\"a8be48090aa1f127\",\"/knowledge-medium/src/utils/codemirror.js\":\"ce11691daed65cc4\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"18954d1f5450648f\",\"/knowledge-medium/src/utils/copy.js\":\"ca0456826e11675f\",\"/knowledge-medium/src/utils/dailyPage.js\":\"61bc44763ca37260\",\"/knowledge-medium/src/utils/dbForensics.js\":\"eb446aacd6a305cb\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"ac8e8a7e858c23dc\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"f1f4e53a496ef005\",\"/knowledge-medium/src/utils/dialogs.js\":\"4ae465300b38b9a6\",\"/knowledge-medium/src/utils/dom.js\":\"a2a4032d5bbf58bb\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"94a42e2564d74696\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"09070c2adcb844a4\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"b7768b71768c2cf5\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"c1483dc4ed525bd9\",\"/knowledge-medium/src/utils/flipSlide.js\":\"bb9b27bd8f2d5a23\",\"/knowledge-medium/src/utils/fnv1a.js\":\"26ad8d1f26fc0661\",\"/knowledge-medium/src/utils/formatBytes.js\":\"d224b68dd2ac6d68\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"b15eb4d1cfdae97e\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"63dedb8020cc3b90\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"188b365615345f70\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"ddfae744da5fcfb5\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"03c11e075a37a539\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"9cf768f40238ea28\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"07f6f60d40036451\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"adc7f5b6e455c382\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"9943ffaf53854834\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"98ae6659c620852c\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"133a258ad1604d7e\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"b295250973ab2733\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"72705516534f40d9\",\"/knowledge-medium/src/utils/markdownParser.js\":\"a0d14ccd9b546c2d\",\"/knowledge-medium/src/utils/memoize.js\":\"1dbdda48e3e3e3d9\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"385f94a1e81c9aac\",\"/knowledge-medium/src/utils/nameList.js\":\"a5b3f43773a17d16\",\"/knowledge-medium/src/utils/navigation.js\":\"a685bfa29c478c65\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"c42ee2edc8e85985\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"f12d033c18477672\",\"/knowledge-medium/src/utils/panelClearance.js\":\"df7fc8804b21111a\",\"/knowledge-medium/src/utils/panelHistory.js\":\"1dc78bddcbee9bd3\",\"/knowledge-medium/src/utils/panelLanes.js\":\"31f9c7273cfaa84d\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"7743e3fb92c9b2fe\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"34ccac460140bb74\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"e760ac25e5f9661d\",\"/knowledge-medium/src/utils/platform.js\":\"90f1b53139c3368b\",\"/knowledge-medium/src/utils/pluralize.js\":\"038c6971119e4663\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"952f3b013b2d093f\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"00b4e2932dda7f64\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"0ed41f85335677a1\",\"/knowledge-medium/src/utils/react.js\":\"9c37c9eaa2294493\",\"/knowledge-medium/src/utils/relativeDate.js\":\"d953a6c712f222d9\",\"/knowledge-medium/src/utils/relativeTime.js\":\"fb1b6cbe4060ed12\",\"/knowledge-medium/src/utils/renderScope.js\":\"9747687617b1ced4\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"702ab2e1b6072181\",\"/knowledge-medium/src/utils/routing.js\":\"387569d3e9b5d382\",\"/knowledge-medium/src/utils/safeMode.js\":\"db5ec49a4ac93a12\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"f747e34c6b07654c\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"b8ed3539a5937d2e\",\"/knowledge-medium/src/utils/selection.js\":\"6a945f0ae143ec16\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"60e7d04987af8911\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"5b2285c61859845c\",\"/knowledge-medium/src/utils/state.js\":\"4857efcca2cd8783\",\"/knowledge-medium/src/utils/string.js\":\"1bf7171e0595c16b\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"59d1ce892da41e05\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"e49c10bea3bb8054\",\"/knowledge-medium/src/utils/toast.js\":\"dd7cf2a793f41cfb\",\"/knowledge-medium/src/utils/toggleStore.js\":\"d262c87e414a96e8\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"8247096f0fbf4650\",\"/knowledge-medium/src/utils/userActivity.js\":\"5d68e58abefc5abb\",\"/knowledge-medium/src/utils/viewTransition.js\":\"4b2d7921a792043b\",\"/knowledge-medium/src/utils/viewport.js\":\"435f86d2d6190143\",\"/knowledge-medium/src/utils/webLock.js\":\"91a5e688dced1aa6\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"9b82937cf2b521e4\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"bf1aa0da280c501a\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"a4d83b42fb21189e\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"e8ef85cd53bfb23b\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"fd4cdfa7b9e90251\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"8d2b6efc33a96644\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"39f4583d774a89f1\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"5a434d34ac372e25\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"b94c9a2b7f807283\",\"/knowledge-medium/src/vendor/react-dom.js\":\"6bc492aa001c27f7\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"9af225f8bc5086a7\",\"/knowledge-medium/src/vendor/react.js\":\"5d6912b9ded82d6f\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

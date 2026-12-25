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
		buildId: "8d841fb7d0e7-06c6e846",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"01c4ff967d285471\",\"/knowledge-medium/index.html\":\"01c4ff967d285471\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-Dubyr5d9.js\":\"c193087e663149e9\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"3a12935a27482065\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BnUuOwvi.js\":\"07fcded4825592dc\",\"/knowledge-medium/chunks/FacadeVFS-BBq4rlW_.js\":\"9a0c3ee651bdcd2b\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BRtSn5ja.js\":\"87f2bfde5dee287e\",\"/knowledge-medium/chunks/MemoryVFS-pB5m5nHO.js\":\"a56c420786028f56\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DcbGwLPN.js\":\"a775a7a0bcfeab3f\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DmysTOhN.js\":\"e4dafb0622351e9e\",\"/knowledge-medium/chunks/Preview-xF8oXsVX.js\":\"86c1cc551501867a\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DCFwARBa.js\":\"404a9338353b3794\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BuxxzXjv.js\":\"40994457dcb23e2f\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-EclvKlDw.js\":\"6244aa37381084b9\",\"/knowledge-medium/chunks/freezeExtensionImports-BXfvqWcD.js\":\"1773acacefd2c95d\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-C35UUt_s.js\":\"d9a848c4c5cf89fd\",\"/knowledge-medium/chunks/react-Cd8vBgk4.js\":\"88d2dbb01c023c4c\",\"/knowledge-medium/chunks/react-CgbmxXL5.js\":\"1f51b46068d5c395\",\"/knowledge-medium/chunks/react-CkM5mOJF.js\":\"9d5c05897b074448\",\"/knowledge-medium/chunks/react-D1luOx6U.js\":\"6e04a926f5ce855a\",\"/knowledge-medium/chunks/react-D3wOvsrY.js\":\"4e6311ebb704c728\",\"/knowledge-medium/chunks/react-DC7J2XdT.js\":\"d3703f5daa6580d6\",\"/knowledge-medium/chunks/react-DmwcxMEm.js\":\"80f7f5850e5adefa\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-B4wHJF1M.js\":\"828c9c85aa17a452\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BvNwYQb0.js\":\"2bc8392e75ad1dd2\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BOZZtlq2.js\":\"806159e9876aea05\",\"/knowledge-medium/chunks/server.browser-MHdKcThA.js\":\"00211ef5df34caac\",\"/knowledge-medium/chunks/textarea-BKsXpaKp.js\":\"e03112d91c313a92\",\"/knowledge-medium/chunks/ui-dmg6MLPN.js\":\"9e0868f50ad09dd3\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"fa25ffd1717a4dd1\",\"/knowledge-medium/src/appUpdate.js\":\"9ff553a3d8844c3b\",\"/knowledge-medium/src/appVersion.js\":\"241f6168c7a39958\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"abfbab61aa56f248\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"1339905e15b4a640\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"7b2b60df0f107e30\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"008f882652840ee8\",\"/knowledge-medium/src/components/BlockComponent.js\":\"01b53b0901d57213\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"460450b59ec32eba\",\"/knowledge-medium/src/components/BlockEditor.js\":\"4948b12f1c75a361\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"0717cd980c62ab39\",\"/knowledge-medium/src/components/BlockProperties.js\":\"a014d8898e88fde7\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"a9f500a776d1672f\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"7d7fce86398d3dd1\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"b01dfda4eccb6d04\",\"/knowledge-medium/src/components/DividerHandle.js\":\"6f9df166b9ee53ab\",\"/knowledge-medium/src/components/DraftEditor.js\":\"bdff97e80f94a785\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"7f5761cc84a75ef5\",\"/knowledge-medium/src/components/GutterPill.js\":\"2993d265c09b4653\",\"/knowledge-medium/src/components/Header.js\":\"4fcd2eaaf98d4862\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"f0659b8ed4b6cfd0\",\"/knowledge-medium/src/components/Login.js\":\"f8b674ff7bc95945\",\"/knowledge-medium/src/components/SourceReview.js\":\"2f135fc59c989d70\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"2a178a93f1fa8856\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"49d8121fec4b79db\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"adffa8f25f50c012\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"b5d5160e48847497\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"220b3497f91a3037\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"92fb1510a1ad558a\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"fecab44477a08dbd\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"3b623770a8a4551c\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"899a907f57673670\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"f6ff63cb621899d4\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"39e78fea5a0ec2d5\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"307e1d69698e82c3\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"8bca543f1943a575\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"1aa4a9e00c38a677\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"bb072804396eb807\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"e64410fa641bdd95\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"9ad1cb6fd89711a3\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"066b88dd11a37df0\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"a6553775eac33345\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"7566fa2e8f3df602\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"bb39911961cfa7fe\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"9b2c74046a070453\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"ef1b2681bb57e65e\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"934344c0fc27c0bd\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"17c2c8a735118816\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"e279ad6fae10900c\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"f4567c76c9135cd9\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"a4922d90e7642586\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"a76dc4e531d4e86c\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"404559b0c8853d5f\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"3286969f0933c30d\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"f1e16fab14b1a66e\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"22c99de3eeb06b0e\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"0e9d6b704ba8ff7a\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"23ea0f37fd0b5b87\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"21812bd33439734a\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"17c69699fe87203c\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"17c377306b8005f1\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"d9e6909a379dafa9\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"7244754b5fa3614d\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"6635ee0190122c2c\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"3198d4dba0c1b59e\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"62a0e8a70204ba1b\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"fa04ed80e409766f\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d40da7a39b29321b\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"ce03419af02d9275\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"289c77ba6da26c6b\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"54fc4e2e87ed8697\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"cff3b9986a4e9881\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"d6dfce086290b25a\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"6649580e8ba9bc6b\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"a2992cd156594b37\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"845382dbf8a0e286\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"033f765bde36d1b8\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"77a771b052c5435e\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"8241930e23b3d857\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"96acf3bb9a7585d3\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"d3e62a684670bfba\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"7cfa74380dad40b6\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"e8e8e46db1aacf49\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"aad5a73a51216f40\",\"/knowledge-medium/src/components/ui/button.js\":\"6692133dacaa5655\",\"/knowledge-medium/src/components/ui/card.js\":\"3e1dced35b9e4997\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"2ba4f4071f056327\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"2e0382fa753c5bf5\",\"/knowledge-medium/src/components/ui/command.js\":\"7255a6aea2f645aa\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"be4d321e2f3b38d5\",\"/knowledge-medium/src/components/ui/dialog.js\":\"1cef8c5f4de9adfd\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"ac99e74452c1a960\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"2d91996f38c17844\",\"/knowledge-medium/src/components/ui/index.js\":\"c2a75f78efb12eff\",\"/knowledge-medium/src/components/ui/input.js\":\"452ddf87fad92cd8\",\"/knowledge-medium/src/components/ui/kbd.js\":\"929b77353a22b3f2\",\"/knowledge-medium/src/components/ui/label.js\":\"697e2db9fd7a02f0\",\"/knowledge-medium/src/components/ui/textarea.js\":\"b075196189bacb0a\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"b02687cd6ed0c546\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"1493f92c60e231e5\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"99c1cf61f41ba9ee\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"7038a4b74765eebd\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"e6603da87773a3c4\",\"/knowledge-medium/src/components/util/error.js\":\"bcb14b5a89a6cd98\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"5cc9c87acc74518f\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"644446d62360e33c\",\"/knowledge-medium/src/components/util/suspense.js\":\"5a659d663aa868b0\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"da7a8043b1c8b7f7\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"7bcd119166666280\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"b7df5fadd1dfec7c\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"cf55d1228a8c933d\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"2f2b48bb63fe5ab8\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"77a95dc04d319805\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"9e5b4c8ab582369c\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"81d8d5f851bdfb86\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"a4c0b0b7322142cc\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"6c3513cf67d66461\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"d88457e8f666f901\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"d7aa2df9f9f2e72f\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"b8a1571d7deab4b8\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"469285ad28209b0f\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"4b993ab991af7a62\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"48b0bd1ad2f84623\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"dba2ca1d73814692\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"4ff52d5ba9318b39\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"4af240b79edeebf3\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"e213947f607ac385\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"032b0130c5825202\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"51b84e043d38de73\",\"/knowledge-medium/src/context/block.js\":\"b6fe7daad0b62ee6\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"1930257ee2bfc519\",\"/knowledge-medium/src/context/panelControls.js\":\"3ebd6122c43dd7cf\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"1e526dfbef30b9e7\",\"/knowledge-medium/src/context/repo.js\":\"103b5beead032870\",\"/knowledge-medium/src/data/aliasClaim.js\":\"6a317b20b4b8a971\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"0260671f0e4982f7\",\"/knowledge-medium/src/data/api/blockData.js\":\"1929ecf0ad707669\",\"/knowledge-medium/src/data/api/blockType.js\":\"42a555cd62dbdda1\",\"/knowledge-medium/src/data/api/changeScope.js\":\"1de20f5b719c891c\",\"/knowledge-medium/src/data/api/codecs.js\":\"7aca48dee0f71c4d\",\"/knowledge-medium/src/data/api/derivedData.js\":\"dbac4aff930902da\",\"/knowledge-medium/src/data/api/errors.js\":\"ad8b9702602fc7d4\",\"/knowledge-medium/src/data/api/events.js\":\"dbedab540697cb5d\",\"/knowledge-medium/src/data/api/handle.js\":\"c373164960d5ec91\",\"/knowledge-medium/src/data/api/index.js\":\"725e97fbb131645c\",\"/knowledge-medium/src/data/api/mutator.js\":\"b4ddfb35427668a1\",\"/knowledge-medium/src/data/api/processor.js\":\"81d93bc8a1bb31d0\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"1e242cc5541cb62f\",\"/knowledge-medium/src/data/api/query.js\":\"07497d068f589b05\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"1ad0a636f76ac009\",\"/knowledge-medium/src/data/api/schema.js\":\"c373164960d5ec91\",\"/knowledge-medium/src/data/api/tx.js\":\"c373164960d5ec91\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"d1bfd23a0a29230b\",\"/knowledge-medium/src/data/api/user.js\":\"8c58baed9dd1c602\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"1932a082b093b7fb\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"b61965204c3851c8\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"46c90000cf609a77\",\"/knowledge-medium/src/data/block.js\":\"f37a5a9ab8401ce9\",\"/knowledge-medium/src/data/blockCache.js\":\"c72d8dd99a062084\",\"/knowledge-medium/src/data/blockId.js\":\"3b3c2e321e2b502f\",\"/knowledge-medium/src/data/blockLiveness.js\":\"5ab4392aa1d21724\",\"/knowledge-medium/src/data/blockMerge.js\":\"0512b2601775f001\",\"/knowledge-medium/src/data/blockSchema.js\":\"a51de882b8a1fcba\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"f2658c86bc8489fa\",\"/knowledge-medium/src/data/blockTypes.js\":\"d6ba73bb744b9733\",\"/knowledge-medium/src/data/childrenView.js\":\"98cd66c8d08cd98d\",\"/knowledge-medium/src/data/clientContext.js\":\"3f3c8e2d5da9efa2\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"56816217ec7427be\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"90b85b1ca6aee092\",\"/knowledge-medium/src/data/derivedIds.js\":\"560091047f286c14\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"4105eb3266df0f1a\",\"/knowledge-medium/src/data/facetBridge.js\":\"88baf62caed2870b\",\"/knowledge-medium/src/data/facets.js\":\"76826727fc6deed6\",\"/knowledge-medium/src/data/globalState.js\":\"0a2321f19bd9810a\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"6e745b84002c7d40\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"d9b1bc6aeb91706d\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"511b80e99b42d71f\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"ffd05d018a2b8c2c\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"dcf9a7e5121e2b36\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"782d08829b2184d8\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"13a84c95fea2baf1\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"efff224c7c0f3ec2\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"8092ec17f4865c19\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"0932c2f043fdb6c0\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"f72fc7a43c18f8ef\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"7b5ad5dcabc93e5d\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"6a55d6a59a13b73b\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"7d3e89be9a94f4ac\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"23b9a0f527f8620d\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"28e077b8f07329e5\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"040189a44abff178\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"61dd1f89c0d49733\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"4a053c4605af1e39\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"1a613bb315a3ff3f\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"7a1375c8d2916df0\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"1ac0d8b08f3dd080\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"9848bbdafae8610c\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"600039b9abe96126\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"e205abbe447ded6f\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"76b788f30a450829\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"839466bfd4ad2673\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"d04ecc44cc1d9cbc\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"541b841aec2f62dc\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"0dbd550f13ca5ada\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"0f5b32ffa8f09361\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"d069e4bcac707082\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"d8aba0a00c951aa6\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"e2e3a3ee262013ff\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"c2b283454b5b8840\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"0977cc5c6088a3c2\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"13cb1db1b2595d98\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"08ff4e9fe73048f3\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"43de5307ea6eee73\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"844db3478d57c765\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"a18a7e83b1f7e749\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"9932821d438bbd0d\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"c4283b18724cab66\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"a55789b28d056589\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"fe08b3a4442d04fa\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"db4d215b20cf10e5\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"112fe9e672d80911\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"860006d5585c0818\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"32fa0dcedb79ca50\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"eb1d5fab4547be63\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"0a760efdf2f6ef3a\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"f703236d46adf471\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"b2046ff6a4765736\",\"/knowledge-medium/src/data/invalidation.js\":\"75e49b1a555a87f5\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"69b09699f4ea4d8a\",\"/knowledge-medium/src/data/kernelPage.js\":\"0c3ab62f620ba34f\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"ffb1f063e5a6dfdf\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"e9d1b15149bba55f\",\"/knowledge-medium/src/data/localDbStorage.js\":\"87b9b5449feb69ab\",\"/knowledge-medium/src/data/localDbVfs.js\":\"c9a8021dd20c472a\",\"/knowledge-medium/src/data/localSchema.js\":\"d80726d3d9615c56\",\"/knowledge-medium/src/data/maintenance.js\":\"4035730eadb5cee5\",\"/knowledge-medium/src/data/mergeProperties.js\":\"09823ea42faaef3e\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"8d71a9fc521e34d1\",\"/knowledge-medium/src/data/migrationsPage.js\":\"264678ed5e77724b\",\"/knowledge-medium/src/data/mutators.js\":\"ccfb3ca77441d110\",\"/knowledge-medium/src/data/openEditorState.js\":\"7253959225530feb\",\"/knowledge-medium/src/data/orderKey.js\":\"be1e5fc364839b94\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"b134a2f54994af13\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d28a856020bb7d1a\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"bb9fa73edc8d2b49\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"b9536ae20a13ed76\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"452a0ad0dcd981c5\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"5241b5c5e1f0d565\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"3b8dc2055f9ee806\",\"/knowledge-medium/src/data/properties.js\":\"be3609a614b6e820\",\"/knowledge-medium/src/data/propertiesPage.js\":\"fcd7c9f3d7ca4d0e\",\"/knowledge-medium/src/data/propertyChildren.js\":\"2fe84b191806c9c2\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"07ddbc18c5284e15\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"9f8d5c5f3e395447\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"afbbc1a13035b170\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"1385dffd7e494d0c\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"efc633e0d580e56b\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"8040c9cdabafdfeb\",\"/knowledge-medium/src/data/propertySeeds.js\":\"bb0cda682d38cb9a\",\"/knowledge-medium/src/data/recentsPage.js\":\"3da2c1f2f34986ae\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c52d57d37a772dd2\",\"/knowledge-medium/src/data/referenceBlock.js\":\"8099b03a1b707ac5\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"31f04914f9b6ec63\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"ab8f42c6471f78c8\",\"/knowledge-medium/src/data/repo.js\":\"683f3570ff80fc5f\",\"/knowledge-medium/src/data/repoProvider.js\":\"7a408efef97ee50f\",\"/knowledge-medium/src/data/rowProperty.js\":\"099182ba4ed6dd3c\",\"/knowledge-medium/src/data/searchFilter.js\":\"87729e151cc87bab\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"8a1af16b478af64d\",\"/knowledge-medium/src/data/stateBlocks.js\":\"b0e9cfa361755e79\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"d9ab6d953ae6c559\",\"/knowledge-medium/src/data/structuralInsert.js\":\"fc02ae58105f7e9e\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"1ef5b233f0a4a12b\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"c255e1707066807b\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"ef182217af2e7af4\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"54ce50e029dbd357\",\"/knowledge-medium/src/data/targets.js\":\"bea22aef8d99c9fa\",\"/knowledge-medium/src/data/typeColors.js\":\"1860f53011830db2\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"f8eae3569eeb09f9\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"c0fcd0b151767ff2\",\"/knowledge-medium/src/data/typeExtraction.js\":\"d8dfc4a53fa5af59\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"fb19501b9a03f603\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"9f91c80a625536e1\",\"/knowledge-medium/src/data/typeSeeds.js\":\"427ebeaa024c09a1\",\"/knowledge-medium/src/data/typeTagger.js\":\"2e50abf0b88bc154\",\"/knowledge-medium/src/data/typedRecords.js\":\"4a1f1e6c6f8cc43e\",\"/knowledge-medium/src/data/typesPage.js\":\"b60d515c2f043b21\",\"/knowledge-medium/src/data/userPrefs.js\":\"036c8fa8fe67e545\",\"/knowledge-medium/src/data/userSchemasService.js\":\"5763d7e90ad6e326\",\"/knowledge-medium/src/data/userTypesService.js\":\"4635bfc833e82e37\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"722282561a1a83fb\",\"/knowledge-medium/src/data/visibleChildren.js\":\"9b69de0c9097fe83\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"4337fa667f086590\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"3673b3e7e993fa7f\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"254cf4aa71f9e5fa\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"c7f3e6413a89eaa9\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"d02083b8c87f1d43\",\"/knowledge-medium/src/data/workspaces.js\":\"90c653cc6211168d\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"6961b246fa47eec6\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"379c4a387fe315e7\",\"/knowledge-medium/src/editor/atTrigger.js\":\"34208c65e5ba1efb\",\"/knowledge-medium/src/editor/autocomplete.js\":\"054b75e693327b9b\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"7fa11639628faf2f\",\"/knowledge-medium/src/editor/contentFlush.js\":\"e4b587873999b07d\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"66220fe4bebca08d\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"6a1413884decd990\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"6add192061358d75\",\"/knowledge-medium/src/editor/insertImage.js\":\"4f0166e499bd557e\",\"/knowledge-medium/src/editor/openReference.js\":\"d0e89024dbdac889\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"9929ffc48c013be4\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"8320d4a4153dc38a\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"cc12e48aa337ebf8\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"acef2c1dc503870e\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"72e19b15db24b4de\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"3a1740a6bac33f59\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"c4a18a8eb366150c\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"2b55817d7694a3bc\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"66dc9d58522b3e55\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"3c78bd46d9a63465\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"cb87d85d135c429d\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"598224712f9f149b\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"e74d388ddb21c041\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"04790cdedba6f625\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"180be1d75d5997dd\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"ff11a7d1443bc677\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"59ac45e126fe0e72\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"2d9b0879411fc462\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"3c5c0a990fb6862b\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"f057672e56aed8b6\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"8a1449ef9dd4fac5\",\"/knowledge-medium/src/extensions/core.js\":\"0d699875e8b05801\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"ac437d3b0f45c365\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"0df1198225f2d40a\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"dac663d874f17e06\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"356387275932714d\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"25064d4f259c3cb1\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"e37467ea192797f5\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"bdd172d18330dd84\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"00ee90cf92abde42\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"1d449acbaea77be4\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"5c292569306fa2a1\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"8eec18c242751f55\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"bb2f6bf80382d957\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"6aecb579df6cac82\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"007e7c0944ec51e6\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"d644a174b71ebf00\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"e56e46dee7b3bb19\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"a5925d4c31729d29\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"0a86050c013b64bc\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"9dc594639874ebdd\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"130829da02fbf99b\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"547c527a2f896671\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"da7c69b1087381b9\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"1ecbffae7d352ce9\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"4158c4a065609815\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"69567ec626c53fba\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"b59c339fd5c1b450\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"4aaeb85653a3e2b0\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"838209c02b55dea8\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"3655476d632aecef\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"6f6b6bd2badf519f\",\"/knowledge-medium/src/facets/facet.js\":\"f84866349f6c624b\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"44dff73c601f4c74\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"c9d9e89bb1e3ff3e\",\"/knowledge-medium/src/facets/togglable.js\":\"a6e0d575eb31a77b\",\"/knowledge-medium/src/facets/variantFacet.js\":\"5b7b77faf84c23f8\",\"/knowledge-medium/src/facets/verbFacet.js\":\"9c6582ac8bbd5951\",\"/knowledge-medium/src/hooks/block.js\":\"6a5817bfce1ae2fb\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"349c664d15199c4c\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"7955b589820dae33\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"f1a767872b32294a\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"52968e49b6c90dfc\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"1d8ca70954e8da94\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"2d737b93f70cf26a\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"6bff847dd4146bff\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"248c50e3d8cdb912\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"6c391e14778f1d3b\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"e623d23b50ffda67\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"48b0d01ade79928e\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"37d267bd986eb176\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"959c08a9e18da418\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"2e82ce863b1c74f0\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"5cef711be6148340\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"6bd33a42119deff5\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"0cf5e6ae467da542\",\"/knowledge-medium/src/lib/utils.js\":\"35edd6e5bf44237a\",\"/knowledge-medium/src/main.js\":\"082687790ffdac46\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"fc826e5bbfdd0cb4\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"03d5f04803e73ba4\",\"/knowledge-medium/src/markdown/context.js\":\"1ee1a985fe130e5a\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"0c4acaaee64d1522\",\"/knowledge-medium/src/markdown/extensions.js\":\"fef9c370ff2ce429\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"b22e7bdf29984721\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"7b4817724bf94a2a\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"867a7b30ad3488b1\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"e12d3144c4d8432c\",\"/knowledge-medium/src/minimal-editor.js\":\"16ba29933b394b9e\",\"/knowledge-medium/src/paste/armedCut.js\":\"46a3b25a6ee4349f\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"7fb116e3b8bdd2cb\",\"/knowledge-medium/src/paste/clipboard.js\":\"3ae5f3902e166f28\",\"/knowledge-medium/src/paste/decision.js\":\"cb83353496321e06\",\"/knowledge-medium/src/paste/operations.js\":\"29895269bc35df92\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"062a8f4cfab0c6ca\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"07c838812f142183\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a3c4e147f219cdc6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"3916048cbb9a1e0e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"43f892e1fd30b71c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"863bdc23f4915f84\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"c940cc061df2a3ca\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"b55b10a2aaec3f6a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"0442a983cf06a489\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"662a89975cbf42c5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"8955c727fae8ea78\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"6121b789780103e9\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"de3df4003f191afa\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"17e4a169416bef94\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"c3c1badf676943f5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"46445f254600760b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"dfb7f248100ee6bd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"caa516dfcdf5d1b6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"cb55f608470787ca\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"1c827bbd039d753a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"b6e8c181429eecff\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"fd0a414917435ec2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"a1dbefa6c479e8da\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"9dc12a311d62013e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"687279edb05c8cb1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"3ff89ce8a1ce44c9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"bbff1d7c6ecbf5f7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"932a107bfc287d29\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"c982a02f83715352\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"916211ab18f8da8e\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"49ca7917958c11d7\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"be63f86a096c9076\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"ffa1a1e374f347d5\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"bc4bb46203fcdaa3\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"57cf1123edc45b02\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"ba808d9b9b9fed57\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"dd32ea78b42ddebb\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"7e1e707469ab3726\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d5e3dcade36b5969\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"9446d91e8126a136\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"6907e3b396de567e\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"6be7bdf68add9977\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"389d476151141900\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"cc528b6ef893b411\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"08b49db0d6ad5f37\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"447a0ad020322069\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"274abdc8d102b487\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"af006093d789f54e\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"b250a039a1955b7b\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"149ac53f851d9cf2\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"3df7f5e421482325\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"4b85f1fb2aa8ade8\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"b825f70e0aed2163\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"224c085595bb03c0\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"2c2662d47f7a730d\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"355cb9a20f5d73be\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"9433301d90044597\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"1ff18e26218d72af\",\"/knowledge-medium/src/plugins/alias/index.js\":\"d9613848f152eb7c\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"654f18cbe8211bae\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"3051c16d12a5e989\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"379d27392afedcdc\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"3c42235edd7bc15e\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"38299fd714f188cf\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"f3b97fbaa5e35999\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"bd487da245b76b61\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"fd5220ee4010bf87\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"506d0473e43e09b9\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"b7f11d59f7f16d20\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"7ce86a7edd97ca21\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"25e4a102f40fb643\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"b259dfc6756dff6f\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"6eb545735b103a70\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"3d8c1554970ddc01\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"55ed903345c0dea2\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"4b7bfbf0dbca8e2c\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"3651672de8744b22\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"7db8bbc078449fae\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"d4f7ee62f1444711\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"b52477a5d880fcdc\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"37d840ffa973c316\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"8515478da77a17a8\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"9e01dfc720e1c82c\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"373e9188fa4f7132\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"d6e6ec96de614204\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"6b690e8d23669bd3\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"c7a4961180f0fda6\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"6cdf13826834fd28\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"1b1e62f9fe521d80\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"be5338f8d13c031e\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"8eebbb20a51c6775\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"a70f2d557c58ddf0\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"6bd3035b3f825386\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"fbfc6bdc41b08360\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"0fc919733acb0ca3\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"85de453fd6054cae\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"74296ddbf79867e9\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"40eab70a301b42a9\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"02d45250c8ba6882\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"cffea8bd8abb8bb1\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"91a41c8f78dc5b65\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"84eace9dbb52865b\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"a1edf45eb5de7ccc\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"cf8e1276252f020e\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"db7545f92059e9ce\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"f2d86a1bd7eb62ba\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"91ee9081d90111b4\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"d3bc89342dc2e5f2\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"72da9a3982b51750\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"4452304d29fe4c59\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"1c99e31ad46d4f9d\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"3972934204f9d795\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"4f8c3aeab12c31df\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"2c7cb94ee1c992bf\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"9c62ef386bb1d57e\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"38236248bdaa4b5e\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"7e320d9ae8e80cdc\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"dc5465e032d01855\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"85a500e3fd3822da\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"8d8beb05381bf9d0\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"33e5bada9efc51b8\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"57c5ad61aeb21bf0\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"2b223ce3c95eef3c\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"f58adac0fa6ecb70\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"296ce83a66970bd9\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"3a8a40a535191517\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"6c8fcb5bcbf24964\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"570a46e6502829bb\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"00f990515b6ee51a\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"7f8629645eb7c21f\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"7dbd3d259314450e\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"69eebbb620bbaf48\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"995066769e90897d\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"63469e178e222a6e\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"ffb2c5ba5d625377\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"03266761a386a2d4\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"fb4533ee8e2224ec\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"4dcf20e872ca3af2\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"7b696b45c123bd6f\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"cc64047fc602909f\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"ca62437cb64b725d\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"fa3ebb38f4020964\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"50b434df6adeb6ba\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"804afc372a44c597\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"7991d1b25a6a9795\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"98f40ad62cba8831\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7fa550a515619f80\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"698288fa7edc8d20\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"ea0bb0cb041c9985\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"3837173c5b1b4b27\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"bda6b69b68b56838\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f6d95cdb6fec07d8\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"158a8f39088ee846\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"b17c72193accb2b9\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"5867c9c4cdac1146\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"69ec907ad83a56d7\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"338acb6a12134041\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"a778542bbd2278c8\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"039a7dce1e4b08f3\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"25bc26534bac55f2\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"5964d3c942cc5798\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"7078e87baf98813c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"af37805f9bd46f60\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"f8e2fb9ed84592fa\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"c2aaeab56af10b89\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"010b5aca9840bc53\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"cc3f6af5a8cb3dce\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"8b1fec4e9a03b41d\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"04bfc40338310f6b\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"3d2e1b34cf4873dc\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"375803c9e48b3e34\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"38c6729bfcb424cf\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"02f665260b0cf873\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"8bf66723b433b0cd\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"73c83a3e743701bb\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"1bc09008d93a84b5\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0143a61f2ebabf01\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"2bc0b2d86a9b80a7\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"318542b9fed1f160\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"57fd14a2a8f0830f\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"b0779dac7ff437da\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"d98207a6f1e9379c\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"c223aa04f1b57963\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"1013700cb8b41b7d\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"f24cbc6944f26ce9\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"e8bbb4d68b255942\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"4bb2d69e140e53cb\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"9cc58f839302ce4e\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"d658717216430a4a\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"d239c571bcfc7b7a\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"345071781998b8d5\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"827c313930254460\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"273118a922e94556\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"76881a982e9f2d8f\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"bc685368d6a848ec\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"75faede1382a8cf3\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"5952a859b76421bf\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"3bcc012c97f9f871\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"3cb26063e4739356\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"a89541f76b83383c\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"b51c02f624889a38\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"0830fb7b2a124398\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"a2059bcc8ecb5d1a\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"86f923cea0de0e77\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"dee4298b0037fdba\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"86e8955ee6e1a3ab\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"b784131638b91262\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"0bd7c9644c1a1b5e\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"75c2f1156e7fae43\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"fb3fbc46f1aa5793\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"d8e98b43fc197550\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"fda9f99f2329b479\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"dabbf3bf93f5cb9b\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"a931bb74f6352c97\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"2733f2458c3b0efc\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"d1da7ed54b700f9b\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"5ed3be44dec54883\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"f1ff845367cefd64\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"56799f5b8ab31d42\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"72e104f7caf3ad39\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"7a842c50fc9b3739\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"c733048f9514a9c6\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"7e4bc16902a2241d\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"a65474e9135a75ab\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"e18654d92c9ce290\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"a7128c3b8967422b\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"4c4c9888caa9c6ac\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"cd7a1092df83faac\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"87d593da09698672\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"8998d36bc0739fad\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"2ddc9dc17853d6be\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"15583205717c67ad\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"7e63afa8fe4e5386\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"e6a0a8ca0568f340\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"55dd787f09e2c0eb\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"8d522e17d1592f46\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"e58ab3748883b5e9\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"ad3958fcadbd38ad\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"8649994d789a0249\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0b40d608b39109c1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"1e12d9032832e9f6\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"b2898082dd4fd73f\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"010be1361eb1d114\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d02aed79fefd462b\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"cf2909dd2b447d1a\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"1e10a57ff79786f7\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"b3c3b15311420742\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"40737fba82ce2b2e\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"37fb7fcc7be21028\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"20af8657db7bd024\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"d42beb1190f83a2b\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"18dcc0995e8776c9\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"a2717bb4600378a2\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"b96da5b0c77feac2\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"e57031616ddb6c22\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"9553d48d6931c8e1\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"06d8bbcfff116011\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"737ffeae6e3a0295\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b99cc0bf7d540409\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"b99e0d2626377478\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"f47eb886b0dc1e21\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"f95968bf409abdd1\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"72f16fad14a8a192\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3c14e407b2301639\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"2e5c5f29e774530e\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"707bfd6d9b1a2682\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"43eebffd124f523d\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"fb0a19ccc6f9dbcc\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"e24fdda3b6d36510\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"9f1b471585e29631\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"5e2ee437f551b5ca\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"e30547695419455c\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"e5cc34dbe664b9a0\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"bd476753b256bbc4\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"eb86b05e5bc027ba\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"18927ee24686c364\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"60702c2679b08772\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"24cc1d524ab5e574\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"2c97b8f139e6db7c\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"2d3722880a1fdf75\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"0d3a1fa32a82f7bc\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"352a7c0c83155ad2\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"483fa6c1585e4423\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"3e865f8a53bbd459\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"bc7da96af4f3cbd3\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"c957fbe9c4796ce5\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"98fe958e848c5afc\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"03c7491d8fa1e5e9\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"fe35b762adcf1f6d\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"143fec6ae752b5f7\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"60710e4f02ee4508\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"0df03cc66699b86f\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"6a1dddac6e526611\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"d71e72ecad6bb8eb\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"a9d1bbc530b3014c\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"b3f14b5c45e87188\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"6a6164ebdd6f6438\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"f3d34acd7b85c32c\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"e7d72f6cff7f23e2\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"84cc7aa4679d74c0\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"ffd28f72837e955a\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"984e3637ed1b89f7\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"d6a0a7b3aa9d2d5b\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"724f2d09aa7622f5\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f659992d18ab383f\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"6e998f2464340c32\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"16a1f48fa1aad8fc\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"76602f7b8ae82967\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"5a1273bd23f4230d\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"8a428cc91d197390\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"c23bc78404e7ea6a\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"9119746dcf9b8448\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"2936116fb77f6bda\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"f87b8678dd09df7f\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"d4d6098da57d76fd\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"6522ef527893eb13\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"1cef55751fcd472c\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"ff883882ead91dce\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"cedf36db3167d03a\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"af5154357d4b0bda\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"949c83937d3b3021\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"c077dd50d88597b6\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"55e322185766de25\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"47c55d7cd4745893\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"b0d405d9d6db6107\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"ea14e24ba0b97ef1\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"0cf922576f655e43\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"2c6c00a1df1f1b19\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"a11b540731746d32\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"1b8797ce2b09ab7a\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"fd07c620634b7e01\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"4ed7a2dcfd76e246\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"3c5252361d974187\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"6d44170b8975ff90\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"76daa63c2cf9337d\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"c2edf955ac7716dd\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"0069ff6bfbaf112d\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"fe5af6c362599c95\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"7fdffded6b13c219\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"55cc11a78f578cbb\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"51d610c094b40947\",\"/knowledge-medium/src/plugins/geo/index.js\":\"57b6c9a2caff9d93\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"f59904bc70367e1d\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"7e821f17fa68bba6\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"f197ed17cb5ee55f\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"6bcbb39b2c8f4223\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"ec3385ba2f209d87\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"f8eb6bb56d2d8b4f\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"4f4d56f74f69fb95\",\"/knowledge-medium/src/plugins/geo/query.js\":\"dd9f0fe9174b5352\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"0002c0278272e9ed\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"aa425bfd096841dd\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"8f33fa7513b7de86\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"7dbb82d5db74b59e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f595f8617b069162\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"185203c23e53da4b\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"9e9ae3ed16ba57ce\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"f5d9032003e0d83c\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"725adb92d7231a90\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"4986f29a6dbcba06\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"bbc12680ed609df5\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"746594471fed19c4\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"49d52d9b3645d4b6\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"c344aeaf13d39c97\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"202feaeb1c4c31f0\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"e972543df23b459d\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"4606ef9826aee9e9\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"82873258be893b4e\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"04b638bd02334949\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"34dbea1a5b53ead9\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"3a12faf5243d360e\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"5a9187be7f1a6473\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"a19a56a0b4ac542b\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"ed6ce998bc4054ca\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"1a7d403727121173\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"ec9e984f16884c81\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"f17ca7c00eb086c4\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"591fe0938519ae04\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"73ca21820dc6a27f\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"811eab64028bc6ac\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"0538c3ea57724857\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"b6a895a320b22111\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"772c6425d3b35c07\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"1912632b2054b88c\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"b685a4249e0dfc04\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"a1ea89300b0a9dea\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"3f250077d0d3e128\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"369653292f33d05f\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"115d3a3a04993dfd\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"2bf82296e53d973c\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"366bc0e0294b2d68\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"8b650fa64417f7cf\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"34d701e152d7ac51\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"76b3c648cb95dee8\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"f90ac04f17848d2f\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"8799ee7155809cda\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"344f841c756d95b9\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"5300002189b84399\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"116dc56c95fc3478\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"618833bcf331dc21\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"6264ff0fd417a1dd\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"9fd6a3f73e9f00a3\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"295fa1e124b408eb\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"992ea33c13fab1b6\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"2f60c48269cf2a7e\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"c4c3ff2790bf2309\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"f69dbffae0ad6eb9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"e6dccbfda24010ad\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8061160f79635149\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"9dcce94f3d9956c4\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"ceacd0700f5fe9b9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"0c51af3917ccaf6f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"75cf80e14114e932\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"612e7115fa493a9c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"96ffd36a178aedb3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"b0ee07422cb59936\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"11c2533228cef310\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e6ac8ae5d193bead\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"755e0e38825e72ff\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"b285d12c0c6cb044\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"2f1d37ca4fa9fdaa\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"c5272f91841140a5\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"5a5119a1f0ff5c2a\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"bd23212b6c86cec3\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"d934ac82b61bca8f\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"8b2bbf3435a72ec9\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"2c72721aa01df3f1\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"c3c8ba31e07dd004\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"8340ca65f50c0060\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"2605e64647343cfc\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"439fb6e482b2e771\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"160a7429059a8b36\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"492ee66b47744179\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"ccd66dbd02181b1f\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"b21289f303e8f96a\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"ddabf9f5513c1c44\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"2276123bc681b5f3\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"540583d167940cee\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"3efe47bf169e832c\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"2a13f780f7cddbd1\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"e05360fcf2284b80\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"16d597e09253bcb7\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"5802cb9de92e275f\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"9a379ad3c1f64c4b\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"63719e9f5dbf26af\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"dfe5b2151127088f\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"7e7de83e830375fc\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"c02a5af1694d4c84\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"e5039ed9d5787e2b\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"80366dba30c5e785\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"dccf98da4660bc51\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"99f63ea58aee833e\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"8429812b6de96ecd\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"c13b486e796022e4\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"b998e9e1e3079231\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"8dac7c900b40ddf3\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"566074e90fe5c154\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"2dd012381893aef3\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"5ac7179fac3af145\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"dadcaef37908212d\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"e16e33739aed6fee\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"ce9ddcd884ab538b\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"647f4ee886f7d672\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"36dc93015f8e3482\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"dd3fb0f06f87b5db\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"92bccfa51b4a7f94\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"0601228ad427f5f0\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"d3fda2d30e83236e\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"093025aecc1d8231\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"650a6efd519503c4\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"7c1e92b17a75f66c\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"5d4746cbfa464dde\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"3b578ef61a489afc\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"9e238c6ba6334c09\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"ad51b1118f0a8e1f\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"21d34e0bf1d9abc4\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"15542724a6b42c2a\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"06a7935e2449c857\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"f91ee6ad314f8788\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"a348fb25eaec5b7b\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"4fa3245ca5b36609\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"1da1d3b7481372bc\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"8f5a11e18522f381\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"d1052489b865ce1a\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"380a448272483592\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"16df428ef645234b\",\"/knowledge-medium/src/plugins/recents/index.js\":\"a0b8a5c7bbf85630\",\"/knowledge-medium/src/plugins/recents/target.js\":\"249606f0359746db\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"007a9dab62cc5b4b\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"d997f4f1369e322d\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"ba7d2ca77831db6f\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"55eaaacafaf4b472\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"b9907c36f0dfb126\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"c413a890cf3d71c6\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"23b8114af448a8b7\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"b6628cac887f8a40\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"12e34ba0b5e1b458\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"cb4d1c4bc5f99913\",\"/knowledge-medium/src/plugins/references/index.js\":\"098bc4c9a1fc8675\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"87dfd89344c25299\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"e48ee5cd09ebc5d9\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"8d902db352befc21\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"c4a7b8aa60e70242\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"fc26d8f4cac22238\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"d901cc685b64879e\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"bf3574ead0a745f6\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"921648b32bd5ec0d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"dbf3ef8281650ef6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"f93bd905f96df771\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"6818a4bd830a51f6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"41ee13eff1831ca1\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"7c7cbba2822737e5\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"b9dfae0412083ba5\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"6087b6004dbf87ea\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"add5395ffaa6ed54\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"bfeace48de062302\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"f26442c21fa22fce\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"e1302be39ac7f64f\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"06da76e0a7cfc85d\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"25d7fe6c718204cc\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"be41b370eced30b0\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"193ecd75086cf254\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"fe91df71c9b50d74\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"5f03c274ff270dc1\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"5ffb9a165c458fbe\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"a36f528a56a55918\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"42053e115d84c1a0\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"c2ff8f273cee97eb\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"c528596afbcdd668\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"8aee3b08fb18bf08\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"bf600a7e8e8c3589\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"7f0e611a9d48939f\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"c2dd6e63fe38c361\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"4be3d890f76b53e8\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"ba2c27e92857f670\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"3771fab2ee3ee47a\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"29e81d593dd0dd4c\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"b636396eb732f19b\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"5fde3cc65fd0a1ca\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"7058eae0e546e1b5\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"d0aede67298a619a\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"ef145fb76a4bf277\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"607861852ef7e4f8\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"48f613006d89dda0\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"16b7f47a30b7bcc9\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"fb56f9103602d906\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"1b3b016dbdf64e73\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"6d45134fcb72ca7d\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"2f71bbf142d2e42e\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"28416080b1e0b685\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"34b7d6394d09a10f\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"a09ca60ec32bcec1\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"95b7e17df27a0a9c\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"71bfa3163818a5d9\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"13752498305a38bf\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"8db74bcef8e8cba7\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"66c887e974a7e1ac\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"c1f223bc546e1072\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"d0c5dc3c847185c8\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"f7596419da459b5f\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"4b473f385f90fa41\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"98d1894cab02499c\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"95bc4aa356dc7176\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"c43a7c87450e5a0f\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"1547c5b51e97cbe3\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"79e27f6dbb4f88aa\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"88944c4dafbfc22f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"6ed571c4360de463\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b0c0fabe23b1b5a7\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"452e6537cc7cedfc\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"1ac3dc55c8e5beeb\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"bc49648133e6e7c8\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"cbcaef3d9aa86b56\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"54650b76f1e5c6e8\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"ca0591db05e862ae\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ee9ee0de2180837c\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"870cdeff643dc844\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"52e0d213f3e1e0e7\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"4601ced107a76f62\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"e2744edbaa23bb58\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"67a8ef6bd2f69c52\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"75acbe37946d3be6\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"e88f1881135476c6\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"fe719b7adc0a7877\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"9ed6a2385c9f7336\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"29cb88414159ce96\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"b69c026e9e6d3644\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"591b76d800d29dd0\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"a8742e5576397bf1\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"0e49360016e39faa\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"829ae29c819cf6db\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"5d6b359b8016671f\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"9fae4cd8c24b3025\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"0df2ff4ee52c4bc4\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"40768733451b9f96\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"42b4451257798dcd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"dee51c49b7704607\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"eac30037980fdac8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"3c8d2e8b3d7192f1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"7489e2904c5a3936\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"9d5c95de9aced395\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"30f3d56804510fc5\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"822618902ae83a90\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"3eda0494c720c699\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"49c205f7bfe5f8aa\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"40d8cb0244ba22bb\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"5bfed621e1a2aa7b\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"23a651c34223a294\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"0a37b9f2b257d6ae\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"78b7b358d607914c\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"97abdca5d0c14970\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"fd65fdadb286ae88\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"72eebe24415ee7d3\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"64799511b0874265\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d8e7e22db0942976\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"c53549ae0b17a8af\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"10df52cb9741aaf6\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"ec532ed8f76185e0\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"95e78f42d602ec17\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"787933eb32bc61c4\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"336f646f712a9912\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"395727fde754483c\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"c6e469f80d28e5ec\",\"/knowledge-medium/src/plugins/tables/index.js\":\"d3b2e373ee773d88\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"29b0fe1a6c58586f\",\"/knowledge-medium/src/plugins/tables/model.js\":\"f7a3f71470f1af8b\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"a9961b2cb17ea009\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"3e5c17412310708f\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"8f86c0e654fe59e7\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"b9e2ae4920d9871a\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"475e95eeca3a873e\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"2b942a225d3dbad3\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"8ccb866c95e7ac10\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"7683b111f25fa00a\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"68a558cc4454fe07\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"3ad96f433be192e4\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"b945b212b17df2f7\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"bb5792852a878f7b\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"243e88e3b61d7d2f\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"81812a3b0608117a\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"e1bd5b61e544c00d\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"6ad8d530913df9fc\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"8e44db1bf3587c3d\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"79069b3e7ce3a310\",\"/knowledge-medium/src/plugins/todo/index.js\":\"b31facb60e4d1024\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"b951574fe71c75ec\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"76e300e132d5c6b3\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"7b06ae2a29fc26a9\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"0a987a93ae4c094d\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"f97a5005040651c0\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"16a9fce89af14be3\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"8ee42a8f5441c884\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"8d34dfb2412e8350\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"21e29e26b9aef531\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"97df86329c84028a\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"5d314b6702c7f278\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"b949ef3e1e1cec25\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"60f3dd177cfd8e63\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"3ffc0e6a8cc5ead7\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"7349dea622f218de\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"ec027a86635b0d47\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"8674b43b1e1f2b9b\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"5d35ad21b11b67b8\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"2f146a5c366e6dac\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"d8374a3b19e2e152\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"0101a6d2d8b714f3\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"46e7df1630c294c4\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"75ee14b6d2a39c98\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"6ebced0dc6c47ca0\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"e3604555dbd63236\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"8e9536a943582d9a\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"bea534a48596babc\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"3bb90a9af32fff14\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"3046054f9a4e1f1f\",\"/knowledge-medium/src/registerServiceWorker.js\":\"b826ac05a3aee1de\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"7f3a8fdfd5f80590\",\"/knowledge-medium/src/services/accountSession.js\":\"80aa8aad90c1f152\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"c6f2e3cb5802a408\",\"/knowledge-medium/src/services/authStorage.js\":\"475826b6872c80a9\",\"/knowledge-medium/src/services/powersync.js\":\"73101715f6e77bd1\",\"/knowledge-medium/src/services/supabase.js\":\"7cefee08ed5d0144\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"325ab062f820131d\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"cd1bff63f3e825ca\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"d977efe01d8d062a\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"7041f8b0539ae279\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"990ac242706c72e3\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"bdf3d0e79a3dc714\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"1be8c91089785d1d\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"01399ba4d3ec7077\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"bbb6332ba69d4640\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"bba646a8f79787ca\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"a9c9a8ad9ab5c531\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"ab06ac5b51b88a1c\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"8c16018083df40c6\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"c342e5d276430f1d\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"879fe5e1132522ef\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"dec85e3795e51251\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"561dd7a14d5010c4\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"3f30e736b2ad61f8\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"8b253cb01ef5048d\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"80782a818a52afc8\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"9e5f54805e4dbabf\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"9f2943122fd88413\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6aaae714eaaeed5a\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"dde310cd7b893607\",\"/knowledge-medium/src/shortcuts/types.js\":\"9a8373791010ae88\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"6559a326db80bf6a\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d0191c30215579cb\",\"/knowledge-medium/src/shortcuts/utils.js\":\"66f6fa69bd1c5239\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"7da4afe54f7775f7\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"40df68712cf927a6\",\"/knowledge-medium/src/sync/byteTransform.js\":\"de87f283bc87ce14\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"82bbd60f6dc7a369\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"ff68e8e20d44d4d6\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"fe14bbee60d17019\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"1c675abfc63d71fc\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"49f514195cb42e61\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"fc1edbf99d4e08ae\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"4aa11b6d999ea5fe\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"ac0173b83895a202\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"db69f5d1148e392c\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"b94e644c9761a27d\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"4bd146a223557c3a\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ccaf2cdb269f026b\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"d6df3c970c6ad44b\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"9fe519560e344857\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"2e043678d056bf8a\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"7214851907a0dd2b\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"36181a152fddd75b\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"75e443fbce1cd58c\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"ba2d517b24eb25e1\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"31a1d6abcea0fdeb\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"c1b047f71e6bc397\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"8a67bd2bad3470fb\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"ab500e4fb8d4a2b1\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"df7db5c3aa50bb24\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"096385e8b202bafe\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"4ed69e42802d27a7\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"c280ff00a15f6bf3\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"c1dcdabdacc2c3cc\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"37a6bd18bb1b89a9\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"17af90e5a6a5b5fd\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"97e6be5a78ef9f0f\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"067cc504ec728f95\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"a36cc7e3fc750e1f\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"843c8fdd5f953c65\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"2d750e1adbe3d794\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"727c96d947434cc5\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ba5a46180929172d\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"0924f8c0d5c82cde\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"cc10285ed886ef58\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"16ec5bb6b239d520\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"af03e773b7d7c0e4\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"7a43678349cba30e\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"428587c88dccc1d3\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"983faefa4f4d63a7\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"5c722b1923f059f5\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"476621a7154d6378\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"0d0f61ba2f75a744\",\"/knowledge-medium/src/sync/transform.js\":\"15a534e1803ecfaa\",\"/knowledge-medium/src/themeBootDefaults.js\":\"102520009f51f99d\",\"/knowledge-medium/src/types.js\":\"d008f13e44089829\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"10128e357dabfbcb\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"c8aab18b961f9844\",\"/knowledge-medium/src/utils/array.js\":\"d24f7c05cc4a5fae\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"1909f7426b70b6b8\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"bba04764930470bd\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"eedd866b35626420\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"0d08b96f383773e1\",\"/knowledge-medium/src/utils/callbackSet.js\":\"86ef9c2ee6f27803\",\"/knowledge-medium/src/utils/clientId.js\":\"d8e970543855cc26\",\"/knowledge-medium/src/utils/codemirror.js\":\"9c3e1bcd5ba01069\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"4b56cb270ca2191c\",\"/knowledge-medium/src/utils/copy.js\":\"544f37f403f7023d\",\"/knowledge-medium/src/utils/crc32.js\":\"d364e2d140bbd50d\",\"/knowledge-medium/src/utils/dailyPage.js\":\"08481630653056f9\",\"/knowledge-medium/src/utils/dbForensics.js\":\"97c600d0e8736fd7\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"70b07477a3abe4d1\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"eb1b72774a390e53\",\"/knowledge-medium/src/utils/dialogs.js\":\"0de147a11aa04ca9\",\"/knowledge-medium/src/utils/dom.js\":\"5207f090c465fb4f\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"74ae999de17bd1ab\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"3fa59336a309f028\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"14357ff3f92d6fed\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"7f8c4803b1cb28ba\",\"/knowledge-medium/src/utils/flipSlide.js\":\"0a2a0e3f705e0ee8\",\"/knowledge-medium/src/utils/fnv1a.js\":\"df704533b88e3061\",\"/knowledge-medium/src/utils/formatBytes.js\":\"34417025d23771d6\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"c4500dd02a7977aa\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"6260a55794381d4f\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"a0c49ab1c9a2353f\",\"/knowledge-medium/src/utils/importFile.js\":\"6df16de40ec2a3c8\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"58ed3115d069b331\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"d66ee70d5a60e226\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"46fecbaaced1870b\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"8908a5998e60da9c\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"aab0fdd6d431b462\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"761ca0896c077198\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"9533a52ab55e1724\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"104b6b8ef341903b\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"aa243913253d3a8b\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"cd8c94504c606007\",\"/knowledge-medium/src/utils/markdownParser.js\":\"2c8989b0e90d9159\",\"/knowledge-medium/src/utils/memoize.js\":\"dd75bacf34b9c270\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"cb2bdc94933d711f\",\"/knowledge-medium/src/utils/nameList.js\":\"4fe1f7db065bdb75\",\"/knowledge-medium/src/utils/navigation.js\":\"179c63c51aa0e03b\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"09f3063e88166824\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"9bec7923d0eae7c1\",\"/knowledge-medium/src/utils/panelClearance.js\":\"72bc6d017ddc0fed\",\"/knowledge-medium/src/utils/panelHistory.js\":\"2719dd95bf37f5d2\",\"/knowledge-medium/src/utils/panelLanes.js\":\"125b48644cea79b5\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"8b94a9d321db8acd\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"5a616a88a6f367d4\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"5a1e63fa782cad4a\",\"/knowledge-medium/src/utils/platform.js\":\"765b78cb3864c614\",\"/knowledge-medium/src/utils/pluralize.js\":\"c0ef10471db55650\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"d54788a5c2305340\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"7419297198649760\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"1df757a5f9b6888e\",\"/knowledge-medium/src/utils/react.js\":\"467ffec33c386b19\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"5d2508628122615c\",\"/knowledge-medium/src/utils/relativeDate.js\":\"8d263e1e00ef603c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"ced3da6d560abb5e\",\"/knowledge-medium/src/utils/renderScope.js\":\"62ee9cb2e559440e\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"3858b064e08fe8ff\",\"/knowledge-medium/src/utils/routing.js\":\"9ee711484da7c34d\",\"/knowledge-medium/src/utils/safeMode.js\":\"65b3dc837bef7195\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"798544769b7928f9\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"6fe578e723b53ac7\",\"/knowledge-medium/src/utils/selection.js\":\"9335638927c91e0a\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"10d3f552c75073a6\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"60c604da80272c92\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"1d6db4d9d82cca9a\",\"/knowledge-medium/src/utils/state.js\":\"42e4e3d5026a7667\",\"/knowledge-medium/src/utils/string.js\":\"4362345450682676\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"0618b1ca1577bcc3\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"c4752156f2f9b8ee\",\"/knowledge-medium/src/utils/toast.js\":\"cb97f7da0550fa4b\",\"/knowledge-medium/src/utils/toggleStore.js\":\"736d37108e510d32\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"7742f59686baa277\",\"/knowledge-medium/src/utils/userActivity.js\":\"5fb80b036bb5b50e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"81b226fd3f9bfef4\",\"/knowledge-medium/src/utils/viewport.js\":\"84cb42bf16709de3\",\"/knowledge-medium/src/utils/webLock.js\":\"45a2b0d6338f4869\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"cf418d4ed9123886\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"0ca0597c82e83376\",\"/knowledge-medium/src/utils/zipArchive.js\":\"9cbf915036827985\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"643dc929cc92bdd5\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"04cbaea1c295f316\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"e602c1878d690127\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"44f841ceac4281b9\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"1cd5624366cc863c\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"c48e2e5e6aa61042\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"55b4f02410eb4220\",\"/knowledge-medium/src/vendor/react-dom.js\":\"2505ffe68f54214c\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"683609ff5194e4a5\",\"/knowledge-medium/src/vendor/react.js\":\"cc76e3b59fb7f4ef\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

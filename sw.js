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
		const warmCacheStorage = async () => {
			if (await caches.keys().then(() => true, () => false)) env.mark?.("cacheStorageWarmAt");
		};
		return {
			install,
			activate,
			handleFetch,
			warmCacheStorage,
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
		buildId: "86f3ed71cff9-8c00cea3",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"ad75b8cacb09a2be\",\"/knowledge-medium/index.html\":\"ad75b8cacb09a2be\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DAaSqE0L.js\":\"69506522e6d5ee93\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"badff3a1a3ce54ad\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CYZ2LhVn.js\":\"f6995234c0a952d4\",\"/knowledge-medium/chunks/FacadeVFS-DN9L5klb.js\":\"ef5101ba5d9b2615\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BM48SYW-.js\":\"794cab66c089a755\",\"/knowledge-medium/chunks/MemoryVFS-IIiDkViL.js\":\"be37f6aaacf75ad4\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Bm1-zLM8.js\":\"a0ae3c1d0d79a13e\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BQFP8-RA.js\":\"00546e15a310142a\",\"/knowledge-medium/chunks/Preview-CKSh6b5i.js\":\"93abb6bddedfd017\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-B9dsh4rw.js\":\"bbf453c895ffddde\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-D0zvKxkr.js\":\"8dc02dd20cbb1245\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-rFNT6Mem.js\":\"8c2b5e7ea53508ae\",\"/knowledge-medium/chunks/freezeExtensionImports-rq8G6qIz.js\":\"7472228b3344fd3c\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-9dPaKsfW.js\":\"f6d46d57c8a98186\",\"/knowledge-medium/chunks/react-B3EiljIZ.js\":\"09bad21dd8996bac\",\"/knowledge-medium/chunks/react-BT9Chg8T.js\":\"8642895c3d5fc048\",\"/knowledge-medium/chunks/react-BWuwyo70.js\":\"8f332bf84c295f3b\",\"/knowledge-medium/chunks/react-D50ty3cz.js\":\"6d376313e1c30226\",\"/knowledge-medium/chunks/react-WBVVrbSd.js\":\"7eeadbe74fcf2f28\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Dakj5frq.js\":\"1a04df89629b5d69\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Cui421eX.js\":\"2b11831e53d53a2a\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CpxCTKjb.js\":\"7a0eddcd3b00f1eb\",\"/knowledge-medium/chunks/react-oq3PgBEM.js\":\"f712f0a841d8f435\",\"/knowledge-medium/chunks/react-wdqTPKkn.js\":\"e291d1ddca2cbe46\",\"/knowledge-medium/chunks/server.browser-DLkko30A.js\":\"4ab4b37f19e58b69\",\"/knowledge-medium/chunks/textarea-pDV_1JWr.js\":\"15049f5995e61b8f\",\"/knowledge-medium/chunks/ui-CCgJE9Na.js\":\"bc4c0d69e8200727\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"872b032f5579ee01\",\"/knowledge-medium/src/appUpdate.js\":\"a6d2443fcb6ac0dc\",\"/knowledge-medium/src/appVersion.js\":\"29a47d0d9813ce41\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"fb4e1a0dbff57a65\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"841e54f07b69c055\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"527286b3a17a4f8b\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"d66f92682aef2dcc\",\"/knowledge-medium/src/components/BlockComponent.js\":\"b148b1c1d13fa115\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"85f4a68bce84acf4\",\"/knowledge-medium/src/components/BlockEditor.js\":\"aac730d3af87b6c3\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"f092f101a33c6689\",\"/knowledge-medium/src/components/BlockProperties.js\":\"df1b6fd9265dd77a\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"58f13f3dd3978f22\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"1d565d3d9e58e9e9\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"18ba231219229384\",\"/knowledge-medium/src/components/DividerHandle.js\":\"0bac20837129875e\",\"/knowledge-medium/src/components/DraftEditor.js\":\"df8171be24708506\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"78a9991562edf569\",\"/knowledge-medium/src/components/GutterPill.js\":\"1c3cf9a8127cba95\",\"/knowledge-medium/src/components/Header.js\":\"5cd01a899c4dfd38\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"bff9453c48dff7f4\",\"/knowledge-medium/src/components/Login.js\":\"ebca27e166c3993f\",\"/knowledge-medium/src/components/SourceReview.js\":\"4d462552a0bca3b0\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"eb853965f3d5b32f\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"da65cc9c2d1ab458\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"f4e950a65d15a354\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"b0bcc4d541e0a898\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"41612686c3c3fb5a\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"40ade8ae34eddcfd\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"0bbfa0f5248460d0\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"b44cf1317b1b9181\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"c7b61b368194398e\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"26e69d1a7bf7cb04\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"db9f95cca4ab328b\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"c4b505ae4ba8510a\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"39e9aab0b9909a2d\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"f7dbca2f0f3cc33d\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"3d414287bfa38841\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"44d45158d67744a1\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"8d7ec5bcbbbe7328\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"afc61392c6cdac0f\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"2369ee0c387abeae\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"e28e295075d52f0b\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"843683354960c330\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"021087a50e9b41ce\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"32704fbeaacb4d89\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"79e3faac9c748429\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"0b4745e3f400b89c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"dfd4e4b1d9877e97\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"6ebefd341ba7662f\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"77f02fa8a8313ed4\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"debf851c2656c74f\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"cda9ca6916a540ea\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"715ae11e9c51f35a\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"2143e18374b6bde8\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"8996b399d0561593\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"030f406ee781ec32\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"118d6210c7f3a32a\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"22c76e2784192ca0\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"04653210e87f78ca\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"0500e9ab9de46418\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"8c09080f8fb267ff\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"1c89269743759e52\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"142f3dbd8ec7a5e9\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"886ffbd7a19e0298\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"c23ed76532494e19\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"a8cc964c01287e27\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"68323d7f582920f1\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"068f66f0fd411ddb\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"c53bbaa8b903c0f9\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"f1d26ff33db03b35\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"fba1a0bfd84a0641\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"bf31dc9a6a2c6208\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"ff0982e65b4fc1a1\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"0203fce08bac7e66\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"e2c7dbebdc1f89d9\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"44003fa7eb240d03\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"deb6316f06d29141\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"87d330f9d6057bec\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"4d13f2856c59d8a5\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"12a7204eacc2f60a\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"66a9aa3f40d3d319\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"03de0cd8490ea173\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"6cee4788e8fa0514\",\"/knowledge-medium/src/components/ui/button.js\":\"fbba8fe785923f60\",\"/knowledge-medium/src/components/ui/card.js\":\"4c0f0f7bcd8b5abf\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"f8c6d1073c535d81\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"c63620c8e23eb7d1\",\"/knowledge-medium/src/components/ui/command.js\":\"1a9a82fb8b2936a3\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"fdbfb76f5eee21dd\",\"/knowledge-medium/src/components/ui/dialog.js\":\"1a7e045246b8ed87\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"f0cb42ead0167461\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"0df6eb8b25c8a0b2\",\"/knowledge-medium/src/components/ui/index.js\":\"b27571e09a4984b9\",\"/knowledge-medium/src/components/ui/input.js\":\"3f6e79d8e2ad9b88\",\"/knowledge-medium/src/components/ui/kbd.js\":\"8b5813f05e591f50\",\"/knowledge-medium/src/components/ui/label.js\":\"152e66edc8ecb7c3\",\"/knowledge-medium/src/components/ui/textarea.js\":\"5cf49fda9b895250\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"0147e9214a5cd986\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"1d4389b92e20e107\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"737a0f560e292231\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"6ed073421acd6a84\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"3a647068d6b95e19\",\"/knowledge-medium/src/components/util/error.js\":\"24c90dc4b38b498d\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"0ee7bb6e7363e862\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"0b8cbe816a561df8\",\"/knowledge-medium/src/components/util/suspense.js\":\"f1d1f44d9fb46f4d\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"158ba407ff1f5a1d\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"4f94e95f68f6ff5e\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"65ee154033e73bf9\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"dd86a72ae71c58b6\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"f8c8fdc180c490ae\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f0d6cd2e8c8c4d61\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"4d07a6500b263001\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"04556e471ae11527\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0edebd3d68701c18\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"bc7fb94a9670ee9d\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"5d9f1e30ce4c99d6\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"1180d259f4eb40fb\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"73099118333588be\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"c75b361eb8a34db8\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"f9ddbba0dc9daa6f\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"8f37b2c98ff49ed6\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"f419cbb46f976d00\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"94083f0680be2a26\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"666dd2ca81eb4fe7\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"06963fbf39012861\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"bbf75a9533844c47\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"6bd3faf097eb7fba\",\"/knowledge-medium/src/context/block.js\":\"64653095d0fdd79d\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"cf5dcef2fcce4ffb\",\"/knowledge-medium/src/context/panelControls.js\":\"bd5e66434e30333e\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"560328479fc8659e\",\"/knowledge-medium/src/context/repo.js\":\"1e747d451b59c3ba\",\"/knowledge-medium/src/data/aliasClaim.js\":\"d6f70505b2598d59\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"ac90395a823ef58d\",\"/knowledge-medium/src/data/api/blockData.js\":\"97615bd1fae211b8\",\"/knowledge-medium/src/data/api/blockType.js\":\"cc470138c741fe59\",\"/knowledge-medium/src/data/api/changeScope.js\":\"afca4321da9ad521\",\"/knowledge-medium/src/data/api/codecs.js\":\"782e4cb9233698ae\",\"/knowledge-medium/src/data/api/derivedData.js\":\"23a48dcb2fd90529\",\"/knowledge-medium/src/data/api/errors.js\":\"4891516f6c8cec44\",\"/knowledge-medium/src/data/api/events.js\":\"beed22fdbec78cf2\",\"/knowledge-medium/src/data/api/handle.js\":\"d0c0ba83b2dc1662\",\"/knowledge-medium/src/data/api/index.js\":\"72fa898892cbd2d5\",\"/knowledge-medium/src/data/api/mutator.js\":\"b3d75b408fac2afb\",\"/knowledge-medium/src/data/api/processor.js\":\"b9bda39073535f65\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"dfa6550b8458eb04\",\"/knowledge-medium/src/data/api/query.js\":\"668b92401fb64968\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"2858fe4633819062\",\"/knowledge-medium/src/data/api/schema.js\":\"d0c0ba83b2dc1662\",\"/knowledge-medium/src/data/api/tx.js\":\"d0c0ba83b2dc1662\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"fb63fd74533f7b3c\",\"/knowledge-medium/src/data/api/user.js\":\"a209520055f3251a\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"b93cf05014bfd30a\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"b9409cdf7802d7ba\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"bdbadac2cd10658a\",\"/knowledge-medium/src/data/block.js\":\"c48e991f7e672901\",\"/knowledge-medium/src/data/blockCache.js\":\"7d99623063181c66\",\"/knowledge-medium/src/data/blockId.js\":\"f00120399cf84356\",\"/knowledge-medium/src/data/blockLiveness.js\":\"c53d5f75163b9a92\",\"/knowledge-medium/src/data/blockMerge.js\":\"817f305fc2242261\",\"/knowledge-medium/src/data/blockSchema.js\":\"834814ada371f86c\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"ee39ab91a6dfafda\",\"/knowledge-medium/src/data/blockTypes.js\":\"e5a92fda5ed738a2\",\"/knowledge-medium/src/data/childrenView.js\":\"53dc50f48731a461\",\"/knowledge-medium/src/data/clientContext.js\":\"73c07401dc517fa7\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"da23cbb51bf2ecca\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"16559c1d155298a3\",\"/knowledge-medium/src/data/derivedIds.js\":\"e22a74197f119a11\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"454f445107e3875a\",\"/knowledge-medium/src/data/facetBridge.js\":\"b41b52e4e945fff8\",\"/knowledge-medium/src/data/facets.js\":\"12459ff80f3ac44b\",\"/knowledge-medium/src/data/globalState.js\":\"4ad3818b7490bb2f\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"fc70c478edf16813\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"d1adda541f408422\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"a1891a65ebff1288\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"4fb62a32a34e6ce8\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"be7710e56ddbb591\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"83d9ce4683c327fc\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"b0eb602a610bee7c\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"9d860acce8482a4d\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"a04e2be4faf991b2\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"3b989b17961ce75d\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"75d64cc638ad3180\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"03f53451d58d0a9b\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"62bc2085dc331061\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"6e83a9ad2c287ded\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"a94b3dc9054751b7\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"619570355a7dc7e7\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"5d1c97a47a80e7e9\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"b97bf5e18ebe557c\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"eb8e438ea236f110\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"1a9a520ebc0919e1\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"38c2b3757dba3963\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"1d669a6851b1c020\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"dc54a03321e1467c\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"e4b8bf7b5a0fb5ab\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"c095a5c877294331\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"17d14eff8937a082\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"848c4e68dbccae35\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"6143cd1fe26bdfe4\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"912b0200cade2dc9\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"1574a202f3ff5f4f\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"a405c40bfb5f38b7\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"88eeb088151fad46\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"254b8fb1d060796d\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"cccbc986d631e99f\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"073fa0b2f81371e5\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"4cec52d6c73b5e27\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"1408040d559746e0\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"077d7a135f13a85a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"232a7a85c5b42b19\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"bdfc26031bccf1b3\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"17e7ddb9f629e016\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"34f132ed67ebbc29\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"06709cae8aedfcf1\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"57fff0cf7af4bf10\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"e17c83a869a5a709\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"bcde65cbc92595a3\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"bbcff710c52b7394\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"cb3c148760a464c4\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"8a7070f07e9264dd\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"f6b5c2f3c9f3d70d\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"3f3bb1e7517c4e63\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"55ed77f53bfcb851\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"1f8860817c9ba829\",\"/knowledge-medium/src/data/invalidation.js\":\"7367f56f47ff591c\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"b8584ec37a80d9f0\",\"/knowledge-medium/src/data/kernelPage.js\":\"658a49290b4ecfa6\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"5d5dfd41fcafd6ee\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"c393737238edc858\",\"/knowledge-medium/src/data/localDbStorage.js\":\"4709ffdd9d2f202e\",\"/knowledge-medium/src/data/localDbVfs.js\":\"fcae27250832dae2\",\"/knowledge-medium/src/data/localSchema.js\":\"93071d86bdbfae8e\",\"/knowledge-medium/src/data/maintenance.js\":\"95c024d501f1bff3\",\"/knowledge-medium/src/data/mergeProperties.js\":\"87296d44beebf08f\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"f69e713acca35e56\",\"/knowledge-medium/src/data/migrationsPage.js\":\"2208d20fb72d272e\",\"/knowledge-medium/src/data/mutators.js\":\"0f05ebabb75a4198\",\"/knowledge-medium/src/data/openEditorState.js\":\"172ffddc3911c762\",\"/knowledge-medium/src/data/orderKey.js\":\"b96303e32ede49a9\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"3210636d7c710edb\",\"/knowledge-medium/src/data/outlineSurface.js\":\"baed6735a142436e\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"ec9da849bc449597\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"3c44925b1ccce2f1\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"c7c4538cb8db2cd2\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"6db83391c6d53557\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"17c9cf5bdb846710\",\"/knowledge-medium/src/data/properties.js\":\"f1f84f9a42085b46\",\"/knowledge-medium/src/data/propertiesPage.js\":\"548c050f3d97d00a\",\"/knowledge-medium/src/data/propertyChildren.js\":\"deae853a1440036b\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"ddc4549a304bec3e\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"fe752ebb968f13ea\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"235684137fbbf81a\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"0977b27b22a4ea38\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"448741b9881def48\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"19ceb26746bbdc42\",\"/knowledge-medium/src/data/propertySeeds.js\":\"c353ef4af289c915\",\"/knowledge-medium/src/data/recentsPage.js\":\"db11eb676647c87b\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"236495931bde2e25\",\"/knowledge-medium/src/data/referenceBlock.js\":\"63abc71dc30a69c1\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"87739e52341a8bd8\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"04cb1df0c2880c71\",\"/knowledge-medium/src/data/repo.js\":\"4d06a2ea43a623e9\",\"/knowledge-medium/src/data/repoProvider.js\":\"6c31bba1df34569f\",\"/knowledge-medium/src/data/rowProperty.js\":\"327a1e194b7c5d8f\",\"/knowledge-medium/src/data/searchFilter.js\":\"78c0920d823cecff\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"845f80f2f2e44f92\",\"/knowledge-medium/src/data/stateBlocks.js\":\"12cae8875df88cde\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"e0c059e7142a96b4\",\"/knowledge-medium/src/data/structuralInsert.js\":\"442505c0b2ee1440\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"f17146b0225b3d80\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"b54f05129039fe16\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"0e51c735af9ffc5c\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"59e088e4970c548c\",\"/knowledge-medium/src/data/targets.js\":\"d09dfe048143bf15\",\"/knowledge-medium/src/data/typeColors.js\":\"09ca08cc7e42f5e0\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"add6c0b800232251\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"6c54fd2c47cf3140\",\"/knowledge-medium/src/data/typeExtraction.js\":\"531d601a2b216fdd\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"33a05aeb9fbc02b1\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"eee7eb3eb690b872\",\"/knowledge-medium/src/data/typeSeeds.js\":\"49dbb96e6ea6ce3b\",\"/knowledge-medium/src/data/typeTagger.js\":\"deba01617dca5151\",\"/knowledge-medium/src/data/typedRecords.js\":\"36b1eb295251e516\",\"/knowledge-medium/src/data/typesPage.js\":\"97810be7a9a9a503\",\"/knowledge-medium/src/data/userPrefs.js\":\"f3625626f3b604c3\",\"/knowledge-medium/src/data/userSchemasService.js\":\"338b3fa4e934e3cf\",\"/knowledge-medium/src/data/userTypesService.js\":\"b3b569ab067d7267\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"855b412742093d83\",\"/knowledge-medium/src/data/visibleChildren.js\":\"6f3b24bb95317318\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"c5b52a1a2856b83d\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"13db820dd37756ce\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"2d4e8a01a56af5ce\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"b8d96461a04c23f0\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"dfd94c8d1b4d75b4\",\"/knowledge-medium/src/data/workspaces.js\":\"2dca857054253094\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"669985a21490c4e3\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"7a119504e3573979\",\"/knowledge-medium/src/editor/atTrigger.js\":\"62233e13daca9a6f\",\"/knowledge-medium/src/editor/autocomplete.js\":\"75a0e65f776044e2\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"1474deedc92de60d\",\"/knowledge-medium/src/editor/contentFlush.js\":\"e57f65d9840e405a\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"475545dd33ae1648\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"649347edcb16cda4\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"ce24a2b964345a9d\",\"/knowledge-medium/src/editor/insertImage.js\":\"a46a5fd03b02b790\",\"/knowledge-medium/src/editor/openReference.js\":\"ab8267f16469b1bd\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"70458d421e301714\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"3c814e81ac317956\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"6b511fd8aa8bd2a2\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"be11d95262b50b6f\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"ae6a26d308189796\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"5aed7b530e661f28\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"f48611efd1be6c8b\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"0a4d54b1126fdfef\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"05d45ef75bc9590c\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"29b70a5008247f79\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"9ef1dc9413521c4d\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"3dda7b6b0c07592b\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"92c63dd9bfdf09e4\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"21661fc1796dd588\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"417c85a296946218\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"bee9ad054bc4ab86\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"02713db7b01b52c7\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"faa9c337dd8e5008\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"814607248318c462\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"1c8aed47a8634faf\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"f92b0aff5a24efe5\",\"/knowledge-medium/src/extensions/core.js\":\"255484cef1a5865f\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"d75e220ba4f259f5\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"1c756c3508758e7c\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"d4a5c434bc7ccc4b\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"f8be76ca439de527\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"d0ef1d4a8c951cdb\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"0275e1084f0d1377\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"c01f735cab73be5e\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"8ec6bc36d606d1e1\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"d87e08a5d8a4a471\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a39b336f17595071\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"0660998cabe3d8a2\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"a50dbe019571c149\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"e0ce10e224376905\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"9bf7e8f6d374b102\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"7abe64dff762affc\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"91400d385e305664\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"677b41ef60b6c8e5\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"2c5581bacde7b6f5\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"172c72379f8bd840\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"0a1ec5cfd4707051\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"b1e0feb03ea71458\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"7f20dc9031755061\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"47af9afcd822f971\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"ec1195a57c758f8f\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"89dd762fa81dc220\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"14a6699d130307a5\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"c63a0f7d0af8cf43\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"b549ccb870be6636\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"78b8d1b5ae19fc9b\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"19cd804c8aae92d2\",\"/knowledge-medium/src/facets/facet.js\":\"be6a6b0a9e185e9e\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"993bb67f3aa0830a\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"8267825bf9370527\",\"/knowledge-medium/src/facets/togglable.js\":\"6bc1ddea2f1b1fdc\",\"/knowledge-medium/src/facets/variantFacet.js\":\"f6def4555fcdf6e8\",\"/knowledge-medium/src/facets/verbFacet.js\":\"9c1f8c23ba4946cb\",\"/knowledge-medium/src/hooks/block.js\":\"462d7c47e1e84205\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"264e48c2fe7d67e7\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"f08c0f2041367e2b\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"373b1c3eae610ff0\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"7fdb38a9df1e805b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"cdf0daf9e6052bcd\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"ff9ed9941bcd15af\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"32f3972c417b99f3\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"72199687a2da150e\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"572c1bdf0e4b7726\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2669207870489632\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"0cd092938cb540e4\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"0b7626480b437fec\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"ae45d7f89e4be857\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"7b3e8406ade78eec\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"68048924c9fc5119\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"0c170d36fb46dbdf\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"bd197d5219db230b\",\"/knowledge-medium/src/lib/utils.js\":\"003ef56677ffe942\",\"/knowledge-medium/src/main.js\":\"ac4a951df9d36e7a\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"f0f7edebbef7b40e\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"689e25d079890dad\",\"/knowledge-medium/src/markdown/context.js\":\"ee02fd79829d3b6e\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"82ba56483be10990\",\"/knowledge-medium/src/markdown/extensions.js\":\"908761dbfc88ced9\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"ccbbe96de9a0fab5\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"db050f3b181f5e4f\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"110db99a127beff7\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"3414bc127aae2245\",\"/knowledge-medium/src/minimal-editor.js\":\"d091cda88255d1a3\",\"/knowledge-medium/src/paste/armedCut.js\":\"d80b9c23b57bc65a\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"469211a88ad249d7\",\"/knowledge-medium/src/paste/clipboard.js\":\"0d62de8c547406db\",\"/knowledge-medium/src/paste/decision.js\":\"01b1e1c73fa6a196\",\"/knowledge-medium/src/paste/operations.js\":\"2298e648353269ea\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"1cc0ef7af22ac94f\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"ed91ad4317e5e871\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"5f67a03267fa409a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"ade67250f36ad44f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"5dcd773b587d7e45\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"fd9f6314403444cb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"5af099f94840c2f1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"d83a0374b1c19992\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"2342006aa85c4a21\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c3d9ca03eef81663\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"c886a67dadfb843f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"d4df4dc475684a21\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"2bcd794a4390325b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"c3c12c7d266f0874\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"ed21db57e00ca5d4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"285168ecc58ef727\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a8d90eb7c083a06c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"373bada6932871e1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"1ac87fbfb2237772\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"d8c93c31db48def7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"fb8c87a761ac85e7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"cbcba7a9cf4a8b8a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"d22500155d6044e8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"13589060253495cb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"e980407c55d363f2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"8c2883d9a7ae7155\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"9ad5e97d06176e1d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b478a5b1578fa64f\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"f5d457a40a59a80d\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"a208580e488f9a7c\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"a2d09ec3ef95dd5a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"8f8329a60db7b9cb\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"ae30d73b1b757aaa\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"dd84b315e1b13b0d\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"e124d4711c780a42\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"29c3fa67dc38390a\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"ac0fd64260d49184\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"d7a7b4323cdc195c\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"ebafa51c5246b712\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"d2d38d009bac3437\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"3e6977b174ce3096\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"664158e214b65379\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"d1973f3d6a39d6b9\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"bca576878f80a650\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"f3944a8d99473f9e\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"f97fef9c23e9acce\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"c1f6f52463584bb2\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"b214634446ec4a01\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"26ddfd7a911510f0\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"4ef16380c1307dc5\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"04be89b1c88ce1bc\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"dfc02e4038eeb985\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"58b8bd8e450d0481\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"21d003b07ca376a0\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"cb65c9eeaa6335d2\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"ad18a626586bd2a4\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"3a810b0821a388e8\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"b00b6d6e47fbd6d3\",\"/knowledge-medium/src/plugins/alias/index.js\":\"6be0aea1b38c7564\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"584a1f6f2628fed0\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"12da0429092a933c\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"29a4b77c0a882094\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"2c950ee31838cadf\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"873bf59855aa6438\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"db511d8879ecb652\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"9fcb5f6a9a76a3fa\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"705f96caf48d50ad\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"29f5a4b632a04d5a\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"ab190a0a6a08e21e\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"0a0211efed5b14dc\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"50860c46a8b0e470\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"961b1a1458109070\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"0d7f2f07a8f2a30d\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"2f33da9a79948897\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"412cec4d9477fa3a\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"f94830507f179cc0\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"05a09ed52e3a0f76\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"362456b5cff7b14a\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"c3b27c86676d4298\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"5e9fef9732ede880\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"2f79b0dac391b2ee\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"acfe4436fa9ee624\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"22b0efb835ae0280\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"960d852999cd9913\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"1ddbc1d15b431a3b\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"0224fe2ee830d4f6\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"9b9b3ed7cbb608c9\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"e3961640748a34df\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"43f8f68e77140ca2\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"82e3897b79059cda\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"2fe7d0771fa8072d\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"624b79d989e26324\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"2e700d70585cba1e\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"24247b6b1dac5677\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"a2489515d3cb039a\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"0e5cc2047c95b04a\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"3ae114f7df47dd25\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"4b8d2ff5b20e0d1f\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"b49d4a95333a5d83\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"776c6f81ad9188e4\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"45574e244a6fce20\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"c895bc5805c5439d\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"342c9ac2e4977c9a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"03b939442b57e27f\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"026e2335c52e75b4\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"51b3738ee53623c7\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"89107bce6a989b24\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"61e838da6aa2f005\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"8019e7e857c1ca25\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"a9b0e3f2ba67e2c1\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"9c28875fee4a6146\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"61978b9875331630\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"8a2da87f0c65dbe3\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"af92e0aae1937fe5\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"aa7555e5969e8f52\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"2795bca5ea1dff32\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"9c85f980805e8dc7\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"85717d2f0eebc31d\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"2b7df5c7f5911a79\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"2a6262868c39ac0f\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"096a066a5efb93b5\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"481c1e60042bbd47\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"ee3c94c4dbd751c7\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"afb8736bf3e03408\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"dcff05ad029269de\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"ffed036053d4d6da\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"16e2e1b528949a02\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"8448cb10ebfceeac\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"e8c906b2a5187d27\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"7c9523716bf3d94b\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"ac4b442d743018a0\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"aeaee69e5698ac21\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"931cbd636a4ee3a9\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"71be9dc70a3b4d8a\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"71f31a47faee1817\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"fa948d0a2be8ea44\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"fc65a45d53e993c6\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"1246e99c88d5ed43\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"a19754fc8d265bd9\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"28b618c973f95a06\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"fc6505769c62ec41\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"dc2bc07c40bf554b\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"1b8c46d9f25be80c\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"6d57236c55809943\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"868c297199d7f976\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"24b027424f257c1c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"900ad7c74ebe2f1d\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"64f504083e1c173d\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"31c2d2621df5d30a\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"b1bdbe061816e48e\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"8ce221fec6762db6\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"96a850f65594c10c\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"60296797d29d82ac\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"044591b2fd3f1746\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"c90ea96ede8dba80\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b80dd9cca95a93f1\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"5cf9d620174ef3bc\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"b5a540b6baaa312c\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"c1db4dd5408011ef\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"fe66f5dbf184cef6\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"8de371ef3bc865fd\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"1eda898ad031cdee\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"94f81147d2a580e2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"3079ffd4be352549\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"b8cb8b837f1fd9d2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"2ca66dd69937dd36\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"4110692a44b45530\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"18c585e91626bc3c\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"e4cf8acdb95b3300\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"01cabb00a97a51e8\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5f089c5c69bbe6e0\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"ed4574139c352a42\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"a9fc7b958671c620\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"ccbf6424adac2886\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"4c0b767ac35e3f7a\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"c49dbc6046dc1ee4\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"0cf81f281456f38a\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"ef81bd0ea53ae9a1\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"3c01162ef928f481\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"caa43b3052b6af17\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"65de1a419956380e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"a0da6b4011751db5\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"56e3fd2048b3ede8\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"d3ac2be345a6436e\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"2b3d7292ed3caf16\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"4476836b2ce5702c\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"feb7887a8b39ed45\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"0b61b5bded69e362\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"d4ebe1270a995f2a\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"4da6ec59129a51bc\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"0570040a71efa430\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"bcab3bffd500ebc2\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"74fc483a36878ced\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"f1cec2bb8f9d6d8e\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"86b815afbc3ae175\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"d39fad0ff23d3219\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"37e0529b9cc7d4c7\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"d5f69b1df96dc302\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"224ad8922a48daf6\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"67acac85fc0abf5c\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5c9972e7f9089efc\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"796995e29817a863\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"0fd8cf7ebb5f9e10\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"83e7c9b04ebc86f4\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"f9a94d5afbefa243\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"ffa2dd6129580531\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"bbeb7017db536553\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"aa6dcb08fbafecf1\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"c9b5685c2daeefdc\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"b7c4b1c80a318fa1\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"2f9ecdb22b6beae0\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"5fb8b0a411402765\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"ba78649fd16f53ff\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"be67a4230f7584cc\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"b630284b0ebf41eb\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"889c2544f3f464b0\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"aa30ed2d03922cac\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"cc3d0addb3580f57\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"43c6adb4303a92e2\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"6dd3486bf4dd5699\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"a12b3aca5c6ce560\",\"/knowledge-medium/src/plugins/command-palette/ranking.js\":\"a051edafdfe44979\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"3a115215dc1de523\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"1edc3f779a1e3f2a\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"0db713627d95acb1\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"4d1f28991322379c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"59240fa4eebef432\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"19bc3d31970efca7\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"02e6a51296b2136b\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"b52ac7e37e5ec8e6\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"b14bc957c895c641\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"860d016418d788d5\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"02e9e3cfa9cca138\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"ccc03669d7b83f27\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"9db199e8aed25054\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"8603694d822ebc36\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"feba7b3c138d25b8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"f687888e07b5434c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"7b2425bfe9335ba8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"77d8ebc7f5ffe8a4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"57fa8daeca4eb3df\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"3489c37192db8f04\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"408756f707d1f9c3\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"cfa8b253d7ea10b3\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"a85644f0118b1327\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"60ffb449f664f8e6\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"e05ac7aca5f4e64c\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"e8328b6b5ca1724c\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"46df76d05bc20952\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"37286162791c5857\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"ff2371ae82b8549f\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"d38d99048155288a\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"54971aee2559f7e7\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"b95779181ce434a4\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"3942ee237c1e09b2\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"bbfff4e43ac7c8b8\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"6271dcd7db103a08\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"482e362f25c93309\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"3fa91574eba328b3\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"435030723526f91b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"fe3cb85d9d74e8c5\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"6685873e69c238a6\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"21df97653dd01f7f\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"d2579dfd2f050980\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"3010c1f60a5dd30b\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"cf1f5fe44ee1645b\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"f201ef1499167900\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"afb55b0fb966ad95\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"8ba1b038d552a9e4\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"2f1ec7fc07c63e8d\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"375f9f74ad6234ab\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"10cc90a65c772430\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"fc7eb5ea67fc51d3\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"186f5009e7b7bb8a\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"da308f74fafdbe34\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"59f4cb152d2695c6\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"0d512a2bffb5ecdb\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"9da82addb28656ee\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"8e3cf092bb8bad58\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"9f7ec52559ac907b\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"3bc3989873fd0381\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"239b188e0f5d26b9\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"24ea6541a18950c0\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"206281e14a9cfec2\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"d103ea7eee57a8d8\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3604112c3e9923cf\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"a0d80be6d286fbdc\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"17bb52dd065970ce\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"95373674aecbf5c1\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"bf1ae05444454862\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"765a3acc307f2c76\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"cab2ccb568f66184\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"e4374ee964675a41\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"24266e774602a047\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"e09b568a37eeddf9\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"10aa3e8c525eeb32\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"6263b8c9fd5f1a3f\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"97be3068d839b034\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"63f716f9a309a692\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"a6953504da0aee33\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"4dfac831af347a1e\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"1a028a9f7ad0a50b\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"6bb1f9c635ac1e21\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"602f7070d54761c7\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"5205f122cd431fa2\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"68f6b90a00d3a245\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"2657c07930ea2b90\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"892b12d999654363\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"11b3c4d2500e309d\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"412b2bdfebfa19a9\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"861db33a08edd709\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"78cb48882e46de5a\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"a00c76c37925b9a1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"49fb75ebf1899665\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"d368990c127ade0c\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"ecbbfef6ae42809a\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"ef8e6118d20ca936\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"03c01e0cf096f569\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"c17bdda065989b32\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"8b321742df2f206a\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"3af30e608f9fbb63\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"e0008f7d6a6f1416\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"077fb5c616d7ac1a\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"e2f147d6079c4cb2\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"4e4a7c8d351b4719\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"f5a721cf75554f37\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"cd2193a11b03ea8b\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"b1bc1ddb6d7e26ed\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"204e716037f367b7\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"63646edb8e91cb0e\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"3df17f7adf89ed14\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"2bf9f23a0698e745\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"b3edf27072cf75fe\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"3c684001884ba766\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"5264de7f2ae3ec3e\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"fb60502407384e2e\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"a3e29c170931c194\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"4db05b20a5f25d4c\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"8a4feb48a57737e0\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"34e922b5dab36435\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"6c737f27ee29701f\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"b7d23a9054629a5f\",\"/knowledge-medium/src/plugins/geo/index.js\":\"28381dab4617ec9d\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"6b5ae426572e1223\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"0fc34c435db140e4\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"83c9956ef0ff474e\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"39bb9c5a3dd85511\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"3f2bbae030689d32\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"dcaf155ab32638d7\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"e9334f929f8c05fa\",\"/knowledge-medium/src/plugins/geo/query.js\":\"f21484e9c7fa5b5e\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"e8a7ab2147ba6e62\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"6b118adb6a12826f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"6d3e700f75a3c640\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"03b99723a464053c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"9103da14bc628375\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"f3ee33e9c4c8cf7f\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"4dd88846767c98c4\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"dbb41610fa7436d9\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"c7c1965c2e81d641\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"15660633a0229d92\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"6a79e4abfb4d67c9\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"649c9d561efcac6a\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"e542ac4b948cd22f\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"3eaa0be5e87a1207\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"c4be1441881a583d\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"d9c493b14937f917\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"45098dd5a6abb90d\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"0b6f5a22bb295549\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"d2dbad50afef9ac2\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"e2fc58c25c18a834\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"cc69a60bae64d8c4\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"38b8f28693f1f71b\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"6936e52ba2f00ff4\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"fceac44009ae5d89\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"8cca823c7b3bd410\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"61c1282e9e5894e3\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"2fced0d60d074bea\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"f1f7d3a88dcc5629\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"f6ec2612150f4f4d\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"d817cb311a176d78\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"608f0b17bc0e9d0b\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"2fe7f7253ea9c58a\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"cd13839c6bd6f9e8\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"79daee9315c8f23f\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"d45f6b7f2c4a6613\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"06e126a8fbeab442\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"77da539b2ee4cee1\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"3bdb93c8de9fd557\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"070a6eb9c258120b\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"3372155f07c393d0\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"a5e0413cb703ebe3\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"90838800d16393b9\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"11875994df8fef20\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"6eabb5662dc40a2e\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"8579cf9cfd1aa156\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d9d6296224e65154\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"8cf637fe0f009cb1\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"b2d944ec4c05b42c\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"038ebda8ed7b1071\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"199ba16f97d8d382\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"4846cc5dbcb54429\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"1c6071b0d5ee236d\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"d8a05f10fab5a742\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"4d6fd32c96c8578d\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"aacc1ac67e075f0c\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"84585b69c0f25ba7\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"b9b812ae80c0bedc\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"89ea12b21e3d134d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"029a3870f560e166\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"a65a9682eb431258\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"8ff2e6e886ceb680\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"b240caf8de69a3b8\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"574d60650baf16d9\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"6b455788aafb70cf\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"dd45f22dafbbd52d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"4ea9c37fdfc9970c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"b76c7f0c6620f308\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"78f6620f3030a82c\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"744b25d28658e1ec\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"42fff9eff0d75b47\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"8740c4fb6dd043ec\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"2df5144078b94df1\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"da36ab1ed06c57dc\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"22ad350b59e88b97\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"6f8e3e7c14fbc169\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"676e969e79654a49\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"44f6bcb451d2a65e\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"043793f8c3b36fff\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"0a43e8e26c9c85f2\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"4ba2c6374b2b519f\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"3b46e50323306a08\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"c787b1d6e0477dad\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"abdc61f1c08d525c\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"b7af937ff3d8d8bd\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"90aa8fe35028c5d2\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"0519a872d06014d7\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"66337f300f2e4f0d\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"41365776d6444856\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"9c8d7070a95bd7c4\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"d0822426ab1bd512\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"eb5b1d37b4030867\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"8ff6354c545b5a6e\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"7129188d7952977d\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"67661813fddb31d7\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"420f011a83872471\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"d423f9a88b920538\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"bfdee3160687fd38\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"702908ac991162a5\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"862f943323731cb6\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"740efa062f8c5553\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"526c726ee7f7556c\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"673035df1d6e65c6\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"d73801f5879dba2e\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"ecfaa18baf534f8e\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"344cb3a53606e507\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"fde611ab1a471ea1\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"128973ddb401a69b\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"f31acfe52496685c\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"0086733fb6a4c41e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"6237c2b1ad61a4aa\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"9ad67b246804ebbe\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"fdc7bacfe8df3750\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"0c180a97a96dcf2b\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"8b45a40f6a5575fa\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"7ca448971df9fa90\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"5dc7ef244fb29c16\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"4913cb103693596d\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"c866c767fd24b364\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"793bc385378975c5\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"fa624d8386cf1ae1\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"2d665f858ef9ecf7\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"839a7ef97cb0e270\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"7ef70ce0fc6cc465\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"34242dc27333f7e9\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"675d631f55cfb4b8\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"82fec091db28976b\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"48faa53a46a1f66b\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"267e3b31b008943c\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"1cd2859ffeecdd39\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"ea6400ea46dd3a57\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"565c8712fd77c7bd\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2fea356ca8e0a0ec\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"d386edd2c504b172\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"c6d4e06ac64f9112\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"42e36bc55d2d66f4\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"c7210420296c8ce2\",\"/knowledge-medium/src/plugins/recents/index.js\":\"4d38db4536acbd1c\",\"/knowledge-medium/src/plugins/recents/target.js\":\"25ae603b3fac6184\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"b28070236e558334\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"f93ae3328272bb9b\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"ecbce40e14704651\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"76d494136949d30d\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"7405e6ebb1884f6e\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"74e58960c1f56b36\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"966df6e2b476bcde\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"22cdaed44dcaa377\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"a6349cc66d9cd629\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"06d302c31bda592b\",\"/knowledge-medium/src/plugins/references/index.js\":\"76af8417544b0b72\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"7d3353e90176dbea\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"413c3a7eb3c96835\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"2582a7867fb61775\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"69986ddd91b1935e\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"f3cffa4d1b970170\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"d7f86c651e819ada\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"a7602da9f5697cbd\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"65a16d87c62b5b52\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b1fcadc2d8b67a22\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"34f246deebf7b703\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"8d2c073ebed30542\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"62fc2965a09c9ede\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"735ab5224ec6ae70\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"e07623ed9339b016\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"e8d0e10347ff200f\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"f41555de13a2ecb3\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"294bc682b446bbb3\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"67fb78554afdb225\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"9009f9227ba7846e\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"8d229da564043ad9\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"0ba053126c3b2fa0\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"9b7db01275d74ffb\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"58458076885c4944\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"e633e43372048f6b\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"bf1251ad0ce7b325\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"a6256d7c42b5a6d9\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"19efc130d1aede78\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"58e71369024e1d9f\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"630d72e8ed9cbe14\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"8d8bbfd7d56622be\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"74a5dc267dc137e5\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"9486a06373b39ecf\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"5c0351133cb83454\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"a13aa38504c3c790\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"3e4c150511c6bc0c\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"6cfdbfe0ea1d571c\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"f0a9b504aa002f05\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"dec0320ca243a049\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"1300aa2c33e6e56d\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"b16d51e90d51f71c\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"b6cab5028539d1a5\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"35421d5a7168e1ca\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"570f467205f55975\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"188f5f1f1edc27b2\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"04c2a9234e105c11\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"16bfc387bd6c75e7\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"e2ae0f94f757bffe\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"c0b79b34e8874817\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"bd4dd27557272ed1\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"56245c13955eb1d5\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"fa8dce9edd87773f\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"a9c71879b1750ef6\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"ebde2175e43e4b33\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"9f236c266aa16d6c\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"4a7233cc75bc61ed\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"c2228930fb163289\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"675e76cfac5fbe4f\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"8a7ad56f86fd4798\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"5a166fe5e395f877\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"971556c337635bda\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"29ecd1e9542fde72\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"54cf48a46f54a033\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"092b9fa67cc1ec7d\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"6e163e8df1851b71\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"959b94b497ac4f53\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"ea10d093995c0486\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"f856016df82b0501\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"40b5d61aeee06a1e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"ef37927b6254f765\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c962a24bbc53b93b\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b1c29f16b846ebed\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"db8fdd1c259bef13\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"d2594f41853751b6\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"afd2d1dce3fc6912\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"dc10d8831b8a0908\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"5c0bc8ba59a457f2\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"826078f7de0c1348\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"33445c15479850aa\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"0415f25514e3152a\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"9cc50bbb92e596f2\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"f3cf4484f73de54a\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"17f0688db71c2d35\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"b800d60f32725f13\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"afabb32097d33bbb\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"6c8abbbadfbbab8a\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"041102702611f8d8\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"edc74c3db3917320\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"2a7b1e20f7400394\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"20a79ee694138123\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"8f6713651a465343\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"d7638fef97b21fed\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"e79e41ebab9d1ca7\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"32846dd6faf0ee9b\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"84862e8bf0da1913\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"ab5ae9f7a4344792\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"d34ca290fd86f65f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"93e52aeaae278321\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"0e440a210709f315\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"33d66346ef8ca825\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"6d27568285c0423a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"329a29fa7cbf390c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"b3ceebfe7faf1c50\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"fd775fbe9cabcccf\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"fccd944aaec9c53f\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"cac16f2292c25de7\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"77db157be34cd4a0\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"22087bec04891870\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f675e77f79a3e792\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"9c01de6c1640aeee\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"11c89c42e34381e0\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"d6e4d375db0d555a\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"507d60c28af8d858\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"92c5624bff0f3825\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"5de275b178db51e1\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"8ab1db29bdd3e2c5\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d54a7c1b2e904288\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"2e4bc4f04573939b\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"36a1fba648a1b7b7\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"6e621729d1325f0a\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"0e2ce25c52dbe535\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"2325fc92a466cc06\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"768c3aa8bf626019\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"e0944f45b8372028\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"3c0c9d13219145d5\",\"/knowledge-medium/src/plugins/tables/index.js\":\"b5bbfcd07884960f\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"fb31cd41358d6d8f\",\"/knowledge-medium/src/plugins/tables/model.js\":\"bed65c041478278d\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"dd59d2e53fe9cdd2\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"2bd2d98755ad23d2\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"9204ec68cb3ec0b6\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"9ed112997174f5d9\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"481ad07646df53c2\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"103534e4bd1e9f44\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"97f5e50048e3d2a6\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"48bc54d46d560626\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"5ad8af676f763823\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"174ed730130f7f5a\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"b280c6a7efebda51\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"553bcd8537f48ec0\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"c6317ec603f3d34c\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"3371cf5aa92c2890\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"4494fdd52df313a5\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"dc32079c05f3e155\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"e89efdaf72622c9b\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"812676d0f3a166c9\",\"/knowledge-medium/src/plugins/todo/index.js\":\"e0e92a69eb05af77\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"17ed64e17e334fd5\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"013e189877ffaf35\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"0be48c63a8d50136\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"bf37d3b8fddfe3af\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"946c3b2d44ff62f5\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"d248da46af3ef7a0\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"354fb9a72bb8c892\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"634cb29f35e1d740\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"011485f62c2d1c52\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"09321370b3cfa4dd\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"6aebcd01a012d07e\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"c0c19b707286eb2b\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"cf5dd0b86a2f06a9\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"54e3245dd66f8533\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"ac6533b2bd9784cc\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"078458674bfbf379\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"1d45752bbf6db7d1\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"a22d87dbb74c07c2\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"0beae3fa7ff90ecc\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"4079ea14a24c7068\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"0d9f075370a7572e\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"818f7bae78aa8fee\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"abc8fe8635d8aa77\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"fce03311a438e3d9\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"1d8dd7502923f45b\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"52ef1dce60e8c9b7\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"d7a8526bb11180a5\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"bde1992c7ed601ad\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"f8a653d199b7c179\",\"/knowledge-medium/src/registerServiceWorker.js\":\"087b3ed3e9d5dc72\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"e5843f2f21d44428\",\"/knowledge-medium/src/services/accountSession.js\":\"2cfbc69dc3ccb371\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"661663f74a002441\",\"/knowledge-medium/src/services/authStorage.js\":\"f9c245e2a306ea9d\",\"/knowledge-medium/src/services/powersync.js\":\"ab8a3aa60a28cd6d\",\"/knowledge-medium/src/services/supabase.js\":\"bfb6491abb5b19c5\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"48fb305f107a5c97\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"239b44bfc0643b69\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f43a6366fbbb7640\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"662ef909f0d8c056\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"fed1fdabc01a3694\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"cb0eda44e70d9c38\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"233558844e163b0f\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"ca0a1a7d060245a2\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"e6d008eb04e57c76\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"935dd2c00eb0103d\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"0ac2235ffc40acc0\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"b42cc73567a853c0\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"6594dc28501710cc\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"48cfb3a5ba9bd9ef\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"320bfbaed80899ac\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"60c5a4bb9be09646\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"f34ceec4cbdc069c\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"93d51760bcccf15c\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"b8e905ac89cba09d\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"b812a1e36ee4cab6\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"8b8a3b0c8fb21783\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"0af64720c6cb2cd9\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"4c88731d222f2853\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"cae11b0696d2400f\",\"/knowledge-medium/src/shortcuts/types.js\":\"f5b5e7da52b5c148\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"6c3107e02cf280e2\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"b2bd18ba1855eb6c\",\"/knowledge-medium/src/shortcuts/utils.js\":\"5a3a80ba73bd9a6f\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"f5d6e749325712aa\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"43f295323ce7ce92\",\"/knowledge-medium/src/sync/byteTransform.js\":\"0142096e7607511f\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"5616646811ddc3e2\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"80fcb076a3a9be02\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"b2da85e2d6f35555\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"f8ef0df0e5d2f346\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"4c5f5db861a916a4\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"2dfd52cfeed61c2d\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"d9b71feb5d9572b8\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"0444a2c779637c94\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"60064579f47c86b9\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"3180ed2e34a9d2f0\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"9811872ff1d86367\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ead52bab46e4057a\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"4ca253ec87adfe7f\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"12214062e3007543\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"cd8b99debf63f663\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"ea8ccbedfb92661d\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"96ce45945afb3983\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"6e9c03ba923ce35a\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"92ba78b39d2f6e29\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"803e74abec153ac7\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"423b0aa827420b1f\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"b8204d365aade106\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"51cde1a4291d8803\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"e26c09da113c8e74\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"ac38bfb3c4c035cc\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"8b249324618060e8\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"963992571e07ad36\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"459fc02c1df888b7\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"70190ae6f2823c4f\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"cf2626e2d3ee8767\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"05ba9479a6512eeb\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"56fb1cdfec1a684a\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"23001043a5a8103f\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"df1c926ba3abd3e6\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"d7312fc462d63848\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"6aba277c9d2c449c\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"4a888a142aa58523\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"582cc85275961b00\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"661d006ff5152539\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"20c338adf16685e8\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"f9b7a744f9a7a550\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"0a231b785e81c01b\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"66bc232d34c19e92\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"9666cafe5720f0af\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"1545389268f55b7c\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"3ff360f8ed98db9e\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"3179f2e114b8df12\",\"/knowledge-medium/src/sync/transform.js\":\"e0f5584cbf64830a\",\"/knowledge-medium/src/themeBootDefaults.js\":\"25009d275eb92dd4\",\"/knowledge-medium/src/types.js\":\"2bf09b7cf0f14bf3\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"6a88a82e3421a062\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"3bc394a89050b43d\",\"/knowledge-medium/src/utils/array.js\":\"cb3e1680b0a6a951\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"9c7ec0e310f7de09\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"c322e80b1523c509\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"a3e11f16f62d9107\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"f4e5070f99b30ae3\",\"/knowledge-medium/src/utils/callbackSet.js\":\"b9515c84c59256a9\",\"/knowledge-medium/src/utils/clientId.js\":\"17fdd9fb4ad367b7\",\"/knowledge-medium/src/utils/codemirror.js\":\"e949f665adb216b4\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"4849d94c5e6e53f7\",\"/knowledge-medium/src/utils/copy.js\":\"b96aa9922f7eb5f4\",\"/knowledge-medium/src/utils/crc32.js\":\"9042a49ccdd4ab51\",\"/knowledge-medium/src/utils/dailyPage.js\":\"fde182e8b0aeae51\",\"/knowledge-medium/src/utils/dbForensics.js\":\"2f8907229dd29c07\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"30006f669929b292\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"659e87d88ff05f1c\",\"/knowledge-medium/src/utils/dialogs.js\":\"07fafd894d9546fe\",\"/knowledge-medium/src/utils/dom.js\":\"b022c87a152e8b2e\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"3f67c2a2d8010de2\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"412beffd1b9bbb12\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"d914f51024d52360\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"171bc3720f3284c4\",\"/knowledge-medium/src/utils/flipSlide.js\":\"059c60a90a82fd88\",\"/knowledge-medium/src/utils/fnv1a.js\":\"bc0d31cb81034abf\",\"/knowledge-medium/src/utils/formatBytes.js\":\"e8879ad1aae9b2e8\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"b775f1a929a1d996\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"771dbe2bffe79793\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"4ed958564229e489\",\"/knowledge-medium/src/utils/importFile.js\":\"a73d1081d624b784\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"bc0f65428eff81d2\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"e9472ad718bc8195\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"740ead9185e4b263\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"24002d42eb2a9e0a\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"3758c5c0f71ee4f9\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"4fbc8ee4da0a7885\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"418621dc87e4201f\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"14541584caf7dcc5\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"1004560ff32a28e6\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"7f85ebfb10489942\",\"/knowledge-medium/src/utils/markdownParser.js\":\"952ca1b912fa3de0\",\"/knowledge-medium/src/utils/memoize.js\":\"1a495a9dcae41a6d\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"2ee848794bf26ccf\",\"/knowledge-medium/src/utils/nameList.js\":\"889d302997d6e745\",\"/knowledge-medium/src/utils/navigation.js\":\"048deab203c27754\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"5fa56fa96e2b5db7\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"c7769b4e74bd7b4e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"e883bc267677c40b\",\"/knowledge-medium/src/utils/panelHistory.js\":\"ac3f38b43f2db344\",\"/knowledge-medium/src/utils/panelLanes.js\":\"9007fb899300b4ef\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"d463f7e4e2bc118e\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f3b68620c8baba1c\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"ee528c6fe01e2d91\",\"/knowledge-medium/src/utils/platform.js\":\"3a2b0e567e09fb1f\",\"/knowledge-medium/src/utils/pluralize.js\":\"0f3e5af9a4b30fab\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"cd43e70bc61ce5bb\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"744ee25fe59ab055\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"92baf4cb73a94aa7\",\"/knowledge-medium/src/utils/react.js\":\"7ccf30e168947b6f\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"0aa5deefbb3ad7fb\",\"/knowledge-medium/src/utils/relativeDate.js\":\"24c3d13e97614a6a\",\"/knowledge-medium/src/utils/relativeTime.js\":\"aad595e99fc36114\",\"/knowledge-medium/src/utils/renderScope.js\":\"da3bb0737fdfed79\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"75b5894eb11ede82\",\"/knowledge-medium/src/utils/routing.js\":\"04be09b8e0f1d187\",\"/knowledge-medium/src/utils/safeMode.js\":\"af633aae037d3299\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"e2c3f6f552b9b1a5\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"66b3abf8670ed4d5\",\"/knowledge-medium/src/utils/selection.js\":\"e2b6465b60878b40\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"a0615a6b164ba092\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"a4a60809403b2500\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"630f87ec1be3454e\",\"/knowledge-medium/src/utils/state.js\":\"4db79f837385b0f9\",\"/knowledge-medium/src/utils/string.js\":\"96de9b1b1c81944a\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"5930f7ed9100d380\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"4aa7944d74fd29d0\",\"/knowledge-medium/src/utils/toast.js\":\"b04b93e4d9699d2a\",\"/knowledge-medium/src/utils/toggleStore.js\":\"7609d8863880c392\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"c3d9202ff81c1e7a\",\"/knowledge-medium/src/utils/userActivity.js\":\"f33a21cbea9b2fce\",\"/knowledge-medium/src/utils/viewTransition.js\":\"feda08359e41739e\",\"/knowledge-medium/src/utils/viewport.js\":\"77badb2c303b3317\",\"/knowledge-medium/src/utils/webLock.js\":\"a466ca4994aa178d\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"69fd42e53a91785b\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"1a3113404b9fa777\",\"/knowledge-medium/src/utils/zipArchive.js\":\"348e63ed8ddca792\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"e42634a84114b378\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"027a6293d1026ebc\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"5e4632dc41c0eb9f\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"c7e3f28a3607fbaa\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"5d506ca4ac852e69\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"32d6491cbee8ebef\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"a2f11631403b7d00\",\"/knowledge-medium/src/vendor/react-dom.js\":\"63c74cfa5709161c\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"82cde1199af7208a\",\"/knowledge-medium/src/vendor/react.js\":\"c33978987b7e7bb4\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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
	sw.warmCacheStorage();
	mark("evaluatedAt");
})();

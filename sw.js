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
		buildId: "a787f6ecc071-0ebd28be",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"5bf9ec9e8f593646\",\"/knowledge-medium/index.html\":\"5bf9ec9e8f593646\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DZyjg1Ze.js\":\"cb5d4f3c81dcf4ae\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"87840dc3733a4a85\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CgiSEqh9.js\":\"5e391d4b36a18239\",\"/knowledge-medium/chunks/FacadeVFS-B3oeUOXQ.js\":\"1c52a9160383c9e4\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-C-GN2Xz5.js\":\"effa043ef8be8266\",\"/knowledge-medium/chunks/MemoryVFS-CixmfWZB.js\":\"116269c89946c8b9\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Ds4tQoCK.js\":\"e7690fc4ac9622a2\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CkV10na1.js\":\"7c87a877b1317990\",\"/knowledge-medium/chunks/Preview-BzKbira-.js\":\"d997a09ab84a5b5e\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DyaP_LEq.js\":\"f60ec96514b161f2\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DES9dsjQ.js\":\"97999d67b4e452fd\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-CcSw1cw9.js\":\"7e1b172e95fc5030\",\"/knowledge-medium/chunks/freezeExtensionImports-DFpkVcqi.js\":\"5c0f7e01337d0b7d\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BVTlPstE.js\":\"c449288d19f3fffb\",\"/knowledge-medium/chunks/react-BXt6pE3e.js\":\"6cfb3cfb41c85135\",\"/knowledge-medium/chunks/react-BYPGJzwW.js\":\"0a32b5818719ed32\",\"/knowledge-medium/chunks/react-C-fdoDl-.js\":\"6bfc7d4d8677b864\",\"/knowledge-medium/chunks/react-COzVLQN7.js\":\"0140b9c927c851ca\",\"/knowledge-medium/chunks/react-CuizMohW.js\":\"60fd0f6122095ac7\",\"/knowledge-medium/chunks/react-DA34ItQ7.js\":\"ded2e2001b2a612b\",\"/knowledge-medium/chunks/react-DF6_Tiwp.js\":\"38c21b484ea4277d\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-C8QnDYlB.js\":\"75d92ee29e9c518d\",\"/knowledge-medium/chunks/react-dom-server.browser.production-Cl9zPWHx.js\":\"98a15fedfbef2128\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CAEcDoR3.js\":\"e72d335534d6b1e4\",\"/knowledge-medium/chunks/server.browser-CGrxrcTu.js\":\"d037f222a3a8112a\",\"/knowledge-medium/chunks/textarea-Bz5SiJHD.js\":\"070353d4fcfcb8a2\",\"/knowledge-medium/chunks/ui-DdA1pJCI.js\":\"c25e55957d47b782\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"c98a6f2855b32ca9\",\"/knowledge-medium/src/appUpdate.js\":\"442b165c3e9825ba\",\"/knowledge-medium/src/appVersion.js\":\"a55c59d3c5f02f9f\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"af4250d95fe3e846\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"494cf92b72f54e89\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"9c171c23cbc3aea6\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"3b51c427d0dc62c9\",\"/knowledge-medium/src/components/BlockComponent.js\":\"abb5eb35885a9bf6\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"141bae1ca50d09cd\",\"/knowledge-medium/src/components/BlockEditor.js\":\"66198a7053f8f075\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"29aa2a0b0c8e0399\",\"/knowledge-medium/src/components/BlockProperties.js\":\"9cfa090f77634a6f\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"2dd0fe940124a12e\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"53705cb0d4a4920b\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"fc8f3afd7dd5ec12\",\"/knowledge-medium/src/components/DividerHandle.js\":\"72b7e06d80852382\",\"/knowledge-medium/src/components/DraftEditor.js\":\"56c307e0857b30e7\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"cded4cc69d58c1cb\",\"/knowledge-medium/src/components/GutterPill.js\":\"bc945dbb92bf6e4b\",\"/knowledge-medium/src/components/Header.js\":\"e70c8ceeb762eb19\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"dd9dec27959342fe\",\"/knowledge-medium/src/components/Login.js\":\"9e302f8b8c4001bd\",\"/knowledge-medium/src/components/SourceReview.js\":\"742e7ee03858e7a7\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"9b439a7839e34882\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"5481087fa326d5a3\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"782cb255cbdbd4dc\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"2ae7ce99e263735c\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"2ad33859a783755f\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"55e5d1dfcb12acf1\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"6dd51599917b04f9\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"310dd8f181f60445\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"234ff784b98cbc28\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"3cbe55a76eb59dae\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"5bdb783ef77f9ceb\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"c818ee9f5f4512f9\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"a93f91cce2ef9247\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"1b20b69e21f6b76b\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"969ae5f62c54958c\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"8bf9ec13eee0dc5f\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"f745079b1ad374a6\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"f3bcdbf0483954d9\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"b2b69d60704a10db\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"e9020a2765a1aa65\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"0ed3fe5ad1ba3aff\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"f7f0ea32637f4b24\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"854c56fb583055fb\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"64c2e6a2a3a6e471\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"47831bd411829cbd\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"750694189f202838\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"4c39b15b393e911f\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"37a630a9c90b354b\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"238db6832ecb90cb\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"2c277032adf52e42\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"faff63599d5b48d1\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"b9a0968f83cbe155\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"f74d63ddbf1544c2\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"5e7c97466fdaa258\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"c448c807b85e31a3\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"f42ae174a5606bbd\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"d2695f612af2ec4d\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"98dbe9103ce332a8\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"3715ea3eeaa76d2b\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"fc20299f42e3603b\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"6b31afca0c8fc000\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"70af53ab0713df0d\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"ce50ed3e0892cb7f\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"1ebfdce75b8ce0c9\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"485741983fb7e6ab\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"0459e6be4886fb22\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7e14ccb86e1af2c8\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"5169394c24a5aaa6\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"cb92ca2a2ee2ce18\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"21f201eaa8144147\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"2eeb6f43190b9629\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"396ff59257c9abe4\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"cc94ddee32f8c9ca\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"3794f098f546f14f\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"0b6c5bc8d5daa06d\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"2310f1293b8fa9f9\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b000dfc20f57d416\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"0a5393c4bf781eae\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"47166685a8fad973\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"028eb334eb0c52cb\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"e628a948daa3487a\",\"/knowledge-medium/src/components/ui/button.js\":\"0077146543815e07\",\"/knowledge-medium/src/components/ui/card.js\":\"ee63cf95a769016b\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"b746e148918d2334\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"e8b1635b66836e52\",\"/knowledge-medium/src/components/ui/command.js\":\"2cf00cc3ab3dd2f1\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"7ed6896f634c5a1e\",\"/knowledge-medium/src/components/ui/dialog.js\":\"7bb3660d1da37172\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"62b9d1f404293589\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"58a2343d45bb1b88\",\"/knowledge-medium/src/components/ui/index.js\":\"0bac1835218e2faa\",\"/knowledge-medium/src/components/ui/input.js\":\"8b2d112dbea5438e\",\"/knowledge-medium/src/components/ui/kbd.js\":\"a0b3bf0dc3fd306f\",\"/knowledge-medium/src/components/ui/label.js\":\"98f8d702f9136315\",\"/knowledge-medium/src/components/ui/textarea.js\":\"34d082343eaa01a2\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"7e30361128f4bd68\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"45dec64aae7fd9ce\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"2e60537688c0d334\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"237cb40b116068d4\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"712227c6ac9292a5\",\"/knowledge-medium/src/components/util/error.js\":\"76e52aaba32d9ae8\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"520af9fa24c49b0f\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"745fe0a846aad42d\",\"/knowledge-medium/src/components/util/suspense.js\":\"271e76f3097db176\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"0c611b7768ab6496\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"39745632c4ea4759\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"be6aa3df096f8ece\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"3f599527112b6ece\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"fb86773fc98c4663\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"7e7e6fd47deb8dba\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"9039b2cb40809e3d\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"0b9bd66d75e8234a\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"c0b3b9503b2d2c61\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"3f9f95a791c44224\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"4b92124efb53cbe6\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"e0af5ddaee505fa7\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"252404ab7a8c1083\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"47a6c8f0482b097a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"77fbc1333934f049\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"d0398709e29b64fc\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"cef0cff19ff14dbf\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"28ddd351b9d51cfc\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"197763d76b4fe52f\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"5b02e856055a86b9\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"18e452ec166a539c\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"9b6384804d99523e\",\"/knowledge-medium/src/context/block.js\":\"189519a3a2a67c78\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"05de3404c7cad315\",\"/knowledge-medium/src/context/panelControls.js\":\"a407b19571befb76\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"716a0b312beac993\",\"/knowledge-medium/src/context/repo.js\":\"969b6dbe8409ac62\",\"/knowledge-medium/src/data/aliasClaim.js\":\"49f58b78ef7cc276\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"a4be2d6f979437d0\",\"/knowledge-medium/src/data/api/blockData.js\":\"3ae0ed7b2452247d\",\"/knowledge-medium/src/data/api/blockType.js\":\"fdbef64db7b2007a\",\"/knowledge-medium/src/data/api/changeScope.js\":\"d62a8bfb4a0bccac\",\"/knowledge-medium/src/data/api/codecs.js\":\"b2f3274522543a35\",\"/knowledge-medium/src/data/api/derivedData.js\":\"9082c6a95fba1bfb\",\"/knowledge-medium/src/data/api/errors.js\":\"b4d83fc7893cc744\",\"/knowledge-medium/src/data/api/events.js\":\"ed7a832aabc116b6\",\"/knowledge-medium/src/data/api/handle.js\":\"8700a377dba602de\",\"/knowledge-medium/src/data/api/index.js\":\"3fc2f13cd003382b\",\"/knowledge-medium/src/data/api/mutator.js\":\"e7dcede2a22944ce\",\"/knowledge-medium/src/data/api/processor.js\":\"62c60bdf3be5249d\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"fa590396b5db58d7\",\"/knowledge-medium/src/data/api/query.js\":\"fae6c1bca4deb91a\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"e1ae20d9b848483a\",\"/knowledge-medium/src/data/api/schema.js\":\"8700a377dba602de\",\"/knowledge-medium/src/data/api/tx.js\":\"8700a377dba602de\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"3ecc888183a6239f\",\"/knowledge-medium/src/data/api/user.js\":\"6488812b7195d774\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"4fb8a60fcb8de310\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"0f75508cf2980170\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"d1818622076220a4\",\"/knowledge-medium/src/data/block.js\":\"7a5e3fd2fb0f695d\",\"/knowledge-medium/src/data/blockCache.js\":\"800a3754621a1989\",\"/knowledge-medium/src/data/blockId.js\":\"d626b7cedb4a562e\",\"/knowledge-medium/src/data/blockLiveness.js\":\"54621380fc2a3fce\",\"/knowledge-medium/src/data/blockMerge.js\":\"486ceba0af1e60c7\",\"/knowledge-medium/src/data/blockSchema.js\":\"7157064411cc4c1c\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"e01b52752e70fe47\",\"/knowledge-medium/src/data/blockTypes.js\":\"32f360104cf68e83\",\"/knowledge-medium/src/data/childrenView.js\":\"d546e3552929eb27\",\"/knowledge-medium/src/data/clientContext.js\":\"1e549098a17c4f37\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"9c13cd98eb186603\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"b560872f55c5fd60\",\"/knowledge-medium/src/data/derivedIds.js\":\"96457c931024e11c\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"92e90c8cf46b0d50\",\"/knowledge-medium/src/data/facetBridge.js\":\"e80f8580912d7968\",\"/knowledge-medium/src/data/facets.js\":\"a79636b43843f841\",\"/knowledge-medium/src/data/globalState.js\":\"45e0e853468a7747\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"8077ddf845ebb50a\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"7123c93f4101d0f9\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"12008d04783c753d\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"b01e3a368680766b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"a62053ba04c24ea4\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"df06a217d0120950\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"1a9e79062f0b9404\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"63e7e210d8b8b694\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"29619cc949ff0dde\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"525562b640dc60ea\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"943095595461d98e\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"85fc05460f7947e5\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"f905fd8ace1851e4\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"87a3a27b9026479e\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"b88382a3be6c9e0b\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"2c153b2cebaa16ec\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"579ec028a4a59c35\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"302dba741f394b86\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"099297313f17c610\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"144f2ed3e0523f8e\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"8737025fa41f61a0\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"e88623abb057a498\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"635919f57e0f2a76\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"3d879ad373d10d2c\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"0e2ed256829c15ab\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"6026f0753bf28a91\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"2c32de620771ecf7\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"a723b2904b086e98\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"2521006367d104cf\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"1f6c773ff7967892\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"334748d0830a315e\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"510195975f505391\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"bce26b0da8765fdb\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"9da40279ec715add\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"284a356246eb45c4\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"e0df0a50729b3083\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"345d3a79e452edbd\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"d11e9e52217ab212\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"56aa7a68c6428c68\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"879929cea40aec6d\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"e2e1b61b8d38f5e4\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"da09c7b11835f33a\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"70b5548db6a766c2\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"c7f0688f790058f0\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"fd711f24eb5b9842\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"b7c470833f9de469\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"03b52639f74bb12f\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"ed28abf776c63e34\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"a65540cffb604fd5\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"125da045f57c2e51\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"f716ed7a2899f1bd\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"3c5c5fb77faab673\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"0b8dc66caf389d19\",\"/knowledge-medium/src/data/invalidation.js\":\"236c9a04e1c2c155\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"bb3ab675d8d56b28\",\"/knowledge-medium/src/data/kernelPage.js\":\"f8f6ca54789fbcd8\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"537c76c9b3f9d119\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"cf11dcba35acc086\",\"/knowledge-medium/src/data/localDbStorage.js\":\"f0101b2e87f9a984\",\"/knowledge-medium/src/data/localDbVfs.js\":\"652fa2489a8ee5b6\",\"/knowledge-medium/src/data/localSchema.js\":\"b22f7bcc9636f896\",\"/knowledge-medium/src/data/maintenance.js\":\"d7edad7a8c27b9e1\",\"/knowledge-medium/src/data/mergeProperties.js\":\"9d7f3a00beebc581\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"66c596536ca9c514\",\"/knowledge-medium/src/data/migrationsPage.js\":\"54550e778574ba1c\",\"/knowledge-medium/src/data/mutators.js\":\"9e7a73fd3d09249c\",\"/knowledge-medium/src/data/openEditorState.js\":\"279aab4cc868983a\",\"/knowledge-medium/src/data/orderKey.js\":\"aef509d35fb28f41\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"72a920efead8330d\",\"/knowledge-medium/src/data/outlineSurface.js\":\"23529d43a0e74dce\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"b6fbe34a2d0a273a\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"ac7dd49821d0ff61\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"761670bfd020a11b\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"fe943f754fb2eb68\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"c6fd85f7ca32af4c\",\"/knowledge-medium/src/data/properties.js\":\"822315897206b2aa\",\"/knowledge-medium/src/data/propertiesPage.js\":\"d0d698c03b14e300\",\"/knowledge-medium/src/data/propertyChildren.js\":\"4a4f42c8144263ec\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"e684e378cc16d3ff\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"234f862c5b00e020\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"0b5afb99a0770155\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"327b6cea4860d680\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"f58398d311bf7cd8\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"0a70fc57c290c848\",\"/knowledge-medium/src/data/propertySeeds.js\":\"3152bfe6718913d6\",\"/knowledge-medium/src/data/recentsPage.js\":\"09581aecad931d38\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"af203e9b2ff18499\",\"/knowledge-medium/src/data/referenceBlock.js\":\"499f2dc7e712b7a3\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"bc1014c420bb45cd\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"b4ebb307b008bf6e\",\"/knowledge-medium/src/data/repo.js\":\"2b79af45083962f0\",\"/knowledge-medium/src/data/repoProvider.js\":\"798dadd8f6930bac\",\"/knowledge-medium/src/data/rowProperty.js\":\"47b0612005989bff\",\"/knowledge-medium/src/data/searchFilter.js\":\"88dca500be860fa8\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"c9d09e51a0464fac\",\"/knowledge-medium/src/data/stateBlocks.js\":\"93f2a43cac928093\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"e863595dfe26550d\",\"/knowledge-medium/src/data/structuralInsert.js\":\"2b45c0c656fc20aa\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"43195ba2469eea54\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"fa3a57804dfab4dc\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"2eae2f7404b1fcdc\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"b4be036bf9fa813c\",\"/knowledge-medium/src/data/targets.js\":\"727b1bfc2c52302a\",\"/knowledge-medium/src/data/typeColors.js\":\"746f4d6f127ef76b\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"a0fbda3401b2a0f6\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"b92bf4e3fbf3fe09\",\"/knowledge-medium/src/data/typeExtraction.js\":\"b7ae086c4164846c\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"6233fc91471f803b\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"884ccef37e418275\",\"/knowledge-medium/src/data/typeSeeds.js\":\"5844bfe780748786\",\"/knowledge-medium/src/data/typeTagger.js\":\"cb07d3a63fc4b5f2\",\"/knowledge-medium/src/data/typedRecords.js\":\"1caeb4b9bd9f3570\",\"/knowledge-medium/src/data/typesPage.js\":\"d47c406c10e117d3\",\"/knowledge-medium/src/data/userPrefs.js\":\"92b02b5e171bcc71\",\"/knowledge-medium/src/data/userSchemasService.js\":\"b2053da297665d3e\",\"/knowledge-medium/src/data/userTypesService.js\":\"cfc69b1aced6d9c1\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"787b2762f502a3b9\",\"/knowledge-medium/src/data/visibleChildren.js\":\"38859e7346fbe35c\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"9772d9d01bfcff72\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"2eee26d93967be44\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"a8ae1d5be35b3e8f\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"2a218ed93335cff6\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"00ea16263a79459c\",\"/knowledge-medium/src/data/workspaces.js\":\"5e4079bc7e1afafd\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"ad05dbfc542c309b\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"eb53b689fbfe3c1d\",\"/knowledge-medium/src/editor/atTrigger.js\":\"3682d028068b38a2\",\"/knowledge-medium/src/editor/autocomplete.js\":\"eac8a274751a6c7d\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"942f48fadb93bc7f\",\"/knowledge-medium/src/editor/contentFlush.js\":\"d612a892437f43d0\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"eac7d8a1d3689b47\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"8e1d639a4b186808\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"2c8fb4b0a1d04b4a\",\"/knowledge-medium/src/editor/insertImage.js\":\"d3a35cee48888dff\",\"/knowledge-medium/src/editor/openReference.js\":\"95c7f557efd11a3c\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"11ce4f26dd6e5c1d\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"2a7975e02631c3a6\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"13b078870c38eebb\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"2c0fb303ad64fc94\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"d2b9b5edd7113020\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"0cb5dbfc34d51b34\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"a29b90dc2dc303b3\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"ad343cd7d2122dfd\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"c60b84fc52612c4a\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"52371fdd333e838d\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"55329f3acc01405e\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"ba2ed54ea5bfa5ba\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"256851fc192b6bf8\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"69fb11310bcaedeb\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"d3a8a891e901d72f\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"605ce70145456083\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"c026e98c0f78960b\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"8bd8d280f16630d6\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d3c3f323fbed5ac3\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"b53afb5a7476fec8\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"d38834ab123a63eb\",\"/knowledge-medium/src/extensions/core.js\":\"73283ccfbb149443\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"18dd131e6b48a85d\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"c8a44876610f5a86\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"82033dbd0221b649\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"7e653cece97e3966\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"11375e708d9b1c9e\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"df068d1e767a4825\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"a1d353b841749143\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"3a5f16b54ac3c87c\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"06d2354e702b1c96\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"1473926c2bcd1fd1\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"c428542f94ec1097\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"79823d46ef3c923b\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"dc430dc76fae9eaf\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"4d41f5dbcd89856e\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"1c1496f7e7a14dcd\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"2ab106f08f37bf20\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"c7287bf508f5818a\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"582575b42f4edba6\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"43329cb62b0e20b7\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"6032d9ae8ed89436\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"bf5d76cc7bebbe60\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"9e7f33ac0a558ba2\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"1d793c50ce4aa65a\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"73214535430b2d4f\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"3eb9072aa3d453a7\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"52120a10a9f1113f\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"e79b9771d9eaf791\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"1eaafc107b580f3a\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"bce8e30cce77c641\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"8a8154ad4c26779f\",\"/knowledge-medium/src/facets/facet.js\":\"415cb3bf62cc8f1c\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"69a44c71ca846df3\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"ca46968eedce2301\",\"/knowledge-medium/src/facets/togglable.js\":\"68eaf6e584e23dd9\",\"/knowledge-medium/src/facets/variantFacet.js\":\"d411bbc261a77501\",\"/knowledge-medium/src/facets/verbFacet.js\":\"db786d217aa0d563\",\"/knowledge-medium/src/hooks/block.js\":\"0060c4fa92087694\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"0b5c821e541cd85d\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"8a35d815314b12e7\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"020ae279d67d36a3\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"36c2e91354d90edf\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"5b279a53800b07b1\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"2e92a19988f2d07a\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"841d84cd7e9c78d4\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"688fe6b85fac9f27\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"84c3fe57cb40fa38\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"bab8941360e3c803\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"4a8566008be445a6\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"e0ad97deccfe7d22\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"3f6fb5e237da7abb\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"2e4e740326daa7e9\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"20a9a8afbeb38659\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"12567cb364fb1b2d\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"a810a0ceefaa456c\",\"/knowledge-medium/src/lib/utils.js\":\"f89a52099df5b657\",\"/knowledge-medium/src/main.js\":\"a83f1740c9af5857\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"4ead8244d6fc11b6\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"8dcb59773a968ac0\",\"/knowledge-medium/src/markdown/context.js\":\"46f12b27cc4fd49a\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"5f77b4cf27d3e786\",\"/knowledge-medium/src/markdown/extensions.js\":\"57af5a9d6ac01ddb\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"64d4a7e3c931663c\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"a8dd01a4ff5721a8\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"b72ca4e802433a5c\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"69d2c810388dac91\",\"/knowledge-medium/src/minimal-editor.js\":\"2915143eac20d893\",\"/knowledge-medium/src/paste/armedCut.js\":\"264a8386f92b158c\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"3bb9b06e5d9204bd\",\"/knowledge-medium/src/paste/clipboard.js\":\"41f1f3bb4043d962\",\"/knowledge-medium/src/paste/decision.js\":\"e703c70c4f5df100\",\"/knowledge-medium/src/paste/operations.js\":\"3d07fadc9abb2f7d\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"f1ef721bc5768c4b\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"9593c735eccdd099\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"d8edfaaf592c8054\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"a6ad1d6320654f3b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"e34e3528aaba5f22\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"c0adabe4dffce768\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"db87d99f66fb9109\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"977cb1381dd14b94\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"3d7167c6179de2dc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c6170bbd9acd785b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"f5ffa519495b8762\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"688aff9db31b0d08\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"e00d0d3f30a39298\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"523624b51867b89c\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"59d23d0066359357\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"ec32a8570ef5ff8a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"5a14a2cb9a6f1b68\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"15e5d206e17bdbc1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"1a9f9f98720bbb7e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"36a94025277ff088\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"c5e0e099c39ccc4e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"c60729754d6cd30d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"04369785c0a271d0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"ea36d7f10de9ceb6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"c6eb871bc95d498c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"8f2f5fcdfad89583\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"ee578a84c1bd44fe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"0163568089b59119\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"f496d51b879261b7\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"9521a9de6d883af5\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"f37d2752f21a645e\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"e6dcdca6a72b6aa9\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"7057625eaffd8ef3\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"5606bdeff7d7d755\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"98dbcee7c576d851\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"63ed4b6c1f1ed295\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"fe47311ada3e0ae2\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"f9b66eed22c97cbd\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d8417be7c622f9f4\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"6cd673648f4f5f5b\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"363a20dd2a0dab2f\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"4fd6e9426d59a4e4\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"0a2851a76a8e53af\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"b82baa003518e93c\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"d125a2ceb34f7db6\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"47009120b9a1520f\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"8233afe80854b8b7\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"dea54ae261661d81\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"f85061473674b0fb\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"27443e2b681f9473\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"6ff4655f63dac230\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"a31ef2c5a605f231\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"4c2058b46a0e7762\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"723689a3ccc5dcb0\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"c594041b7c26ef86\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"6811b13825077351\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"d6e832cdbfa457bf\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"97447d022f71ddc7\",\"/knowledge-medium/src/plugins/alias/index.js\":\"e6fa500f25271862\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"7be70d621612e56c\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"f86905f26479534d\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"02a156fe048ffc06\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"3a6f5b5d52759d3f\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"a0168e9bd4c6082a\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"78ae25e6f5ff7cbf\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"613e18fbd0f725d6\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"24b96618cc0af9a0\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"c6657092e3952514\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"b75cf75fd564fe7b\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"8a21fd8ba5066bd1\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"b43bc1375882339e\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"ff7763564b302d6e\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"3506d12950afa175\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"7ef61349ff19dcef\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"5656970a22696548\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"ba60c515558c3669\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"c060167ee6c8ecda\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"5cc16ae2da7000b8\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"61aa3a475b3c2ce6\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"88163207112852fa\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"81ba3e44eadec215\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"e4b79a64736606c3\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"eab1029d53345111\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"acb4eef177be43cd\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"d5f181895605d87d\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"45d9f7de6af03b87\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"3e1b17b369e6ce9a\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"8947595161706a18\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"5bb43506dc7d0520\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"a182b807399fb324\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"ad7d4ffa02b9cade\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"794871cbf71acda4\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"4672548731ca8931\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"76be6ba8c29cb919\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"2e094b97bb876d5a\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"e5aaf75fa92bdd01\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"4347509f18794f30\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"e5fc7169024636fc\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"6a8e0dff170377ce\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"a2e7ab191c6c1c4a\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"5a2de82ca467526f\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"bbbc73989837e542\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"e51abfe4cea4afa7\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"11bd3213be27a36a\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"fc96a1548dbaabae\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"c3f7083a37fdf40e\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"a880d8e6c4fd2cc0\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"d65827226fed8c9e\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"0ada659c8a714d17\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"5d815967edcbe93c\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"abb03dd61124f4f5\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"b9708914acc3583c\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"04e3d29eb5769171\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"062b8f1263d6e729\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"49095ec5ad842cd9\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"017fa2bb3b803c5d\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ffa8964750865121\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"af213e5523d67224\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"632a6dd46426bdfd\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"9088a9e8e9726394\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"d36b4af94969f931\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"c49ae389f75fa23b\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"f74d747eeefc02ef\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"13b5206388a3cdd5\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"5a7b17f7d735474e\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"370b11ae899d5834\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"cef01e678b8f4fd5\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"02b5044ee7b89ebb\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"99841b683ecc5267\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"65220681438b6c96\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"fe10f216b4e99698\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"c794dcd3f6e29ed5\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"7478a15141681a51\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"773cc9fc9bad047a\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"936682f5f5415a0f\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"04ac6eefd1e0b65c\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"be7a68eaf63ac0ba\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"134ebd660d435f11\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"192318301c1f7f96\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"5452a675a937d340\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"c436ed60999bb026\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"7747d030f889fdbb\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"ed707f3ca8e1c56c\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"b39763f0e66faef8\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"c573049ab4dde5fa\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"68ad94303277d0b0\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"a34fba9fc043276b\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"6d5d701d41473c24\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"82e7ffcaf4354df0\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"f253a9ba46fea965\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"f1da6c874ca00055\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"18d9967c70f46624\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"3a3be21f143eae0a\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"d59afc6a4312abe1\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"57dfec868e805c56\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8928d6df03e1568d\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"338a65a941475f6c\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"209f863e1d4c2169\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"c0b60aa6e4722b57\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"d037efc04add5619\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"493fbbd4dd2b9d36\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"acffc1132535306c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"d2f5d7ad577f9eb9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"1c0dc11b2597b0db\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"3ffa9852a38fb546\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3044546e4a516f33\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"d88e08a5a325601a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"6818d7596fcdbf0b\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"95eff9366ced4818\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"0e78c9da0b443fcd\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"a3663c645e84f7ad\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"0987fa92c5c40a68\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"4fea234312b6210e\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"74b641c29ebc139f\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"be512f0b11ad5eca\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"a5ea7118c7525990\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e5db6b2365814030\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"d20168d9e8fa4521\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"67b27e060723256c\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"1eeace1c652d651c\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"9b9a35553d260ac2\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"57572fe150a495a3\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"776769040ab13177\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"37926ae1ed102b3f\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"6d06c47a20e64d49\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"b608d9301891814d\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"9e5bd66083c02bc2\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"36a60b97338a4d2f\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"709389ed59de60bf\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"f20afa4062bde676\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"8e1120a4be8015d7\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"58009f448d6dc0e5\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"d59508705b41c62f\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"a7a05538579b33bd\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"d0632ffeea406b20\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"0ac67861c7e47efb\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"7743f0bc26d8842b\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"e76cf46c8897f814\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"ef6e8989feee7efc\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"7400172bd97cc26a\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"9728ddd9d8371393\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e897e1d8afeeaedb\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"072a3db6d7cc724b\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"1f2e7806a048c21c\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"e6d4720516bc94af\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"105cafa9293b1c95\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"d37c18c5a3e09854\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"5c702bff07cb3fb7\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"2db65847001f4bee\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"63cfa2418ed16891\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"6773852111536306\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"a562823e7f3fd41a\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"52bb8b5d92777091\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"496a720dd3f73a58\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"d746e375e60772fb\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"4a14f3a908701065\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"b1a8f4729f1356df\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"e6fb55bfce77d3bb\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"2942d67457bc90a1\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"ae64eef59f4ef444\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"f8f48de50ca868c1\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"559a0b39e0e6786d\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"b64081cc71c9522b\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"a6c7d20df008fff7\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"2c8b5e0c7a4aad92\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"0d7f8825545c8dcb\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"c8c73b92c99d7f5b\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"e6def3f8853a056e\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"325d15a611d4a5cb\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"13f0061557424d6a\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"84223072225302bd\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"8b773c45d199954c\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"61f81fdd62f63ab3\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"f43908b41ee24b0f\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"72381b5ca0edd14d\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"a729698242583f3f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"526f1ed51af7f1fc\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"e1e533a4b1eccc83\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"3e1bfebbde547802\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0f916c533ce1cf6c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"7f9c18b5b1b3b240\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"13116720315d77a3\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"db334446fb11adc7\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"f4b3aa2339c4969c\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"96648d87f797e009\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"a894385777f25d52\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"b2347bdceb3a521a\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"4100699fdae65e91\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"d5ab49793ba46a0b\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"ed04f2930d1b1263\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b62e51965cbc0c1f\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"ccea8d5a5f7a91c0\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"cff3552b4deb96fa\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"956eb2fe193c1965\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"11e6b4ad053bb7a1\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"f83afc98ab3e5101\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"0df86b41683125dd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"25691eec5423b8ff\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b7353241ba8e5694\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"02692d659e768f7b\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"3a3e9548b4711d91\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"4573619e66a8a391\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"13af2d09d344aa8b\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b30d13cda189ee08\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"6934fe83a0f0d294\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"44fdb48481307fba\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"5afc53e0d8545ede\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"88aa46be3a9213b5\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"5a421e7c64089fd1\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"4943ef6299b20368\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"bb528491dcfe663a\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"a650e5a3660141f3\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"740ec191abcebaa5\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"65ff3194ffdef416\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"32b5e2fbafc8507c\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"a13cc36fc2d1ea31\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"f7d9d4a182fcfd16\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"a2dd5be6112b6617\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"94249cb64adfba64\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"0b3030b59bc4ff42\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"30b2fee731df2274\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"6d8cd1536eb28695\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"f4f8d6314dc3a275\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"8affc12af91e9d59\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"17fe3a012847619f\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"4955ee867e3608b6\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"c34486de80c67664\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"bb25ae93b8df0a0a\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"70e367b221b96a9a\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"996ea519b798a1fe\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"4a160eb148a2d99f\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"18e5a8408773059c\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7e41128aef7a16b9\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"b970b4ad36a76ac5\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"02cdfaccce25dc98\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"056e91b5821b4254\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"67cbfc807c21ec8f\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"26e4fc7edd0e3266\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"b6389886c2405c22\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"f6ac4963e87e68f5\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"ef2989adb78a9cf7\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"c981d19e1bc1c1a9\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"11fad22f30b9e877\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"98624397425e9f8f\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"2a84712657659d27\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"9a9d5e8deac6b9f1\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"a0adb94d37a2bb30\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"88ffdcb98de2ebc6\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"0edc85c233bb00d4\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"73f1f955f6b99ca6\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"21ba273ff5fbaf42\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"095087b93d751e33\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"5791a7c7c387ab55\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"3517f21306db4b9d\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"7fa4f916eeafdb4a\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"fce989432d4d757b\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"b039e70ff72e96dd\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"fb0d7aad204530ba\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"43a025bf0b4460e1\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"05270e76e35bbb54\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"78e11958c54c8927\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"eae0dffb5481f779\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"07fd50d8b53be36d\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"b7162de1acd7c89a\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"3fc12c1a61162c34\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"23cce62b5350d35f\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"6defb4f1f8674f0d\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"69f9508924b1fde8\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"ab9e3de2ce077bd4\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"768d9d4add2a5eee\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"11a66605cd4370f1\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"739b9ab59cf677c8\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"0122991561a883e4\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"a166a1e7c6ef6071\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"7a87079ddb782142\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"4c9e0da7c1ba25e4\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"697f3e70404bcea7\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"119ff1e8d53d1a8b\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"c2d73ed4ab18e26f\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"533e68520c57d83d\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"6de72c48e3a51f52\",\"/knowledge-medium/src/plugins/geo/index.js\":\"3f10b443894fb838\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"9916ccea5a6f00e3\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"7023b0211552c4e7\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"4316314482ed10be\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"127a9ef99962d6eb\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"010b9dbc0c8af81d\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"e73740bc43e280ab\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"c88d1dec9f23e3cd\",\"/knowledge-medium/src/plugins/geo/query.js\":\"d33deb0f86a7d67e\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"d678e71938048e41\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"cb314b40e648a519\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"c86df3c389555a6d\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"a5905a85c2ba9427\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"7a785ea29afdf5eb\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"167acf3534d532fd\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"d3e232bd26e1eb5e\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"a87958befe2113e5\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"47c53c5003a54e97\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"69054378e93ac0d8\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"6081ae87f09d3af1\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"7faf8098f360475e\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"b2c98d4d466e8b2c\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"5a10a1d50125a729\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"235510777a3b7822\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"5db07708a9fc4cb8\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"b10693e5db9ac022\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"ca5e5d4adbc6ac74\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"77f45013467f1ead\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"ad2008440fb4b25e\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"450daa15b4c68259\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"09fe2baf10c4f47a\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"1df95125dfc5c2e3\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"5601ba82100431ee\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"98e8109c26f4a924\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"ad0ebc83c4837339\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"31f58c3037c2235b\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"75dc532c666ed379\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"b14d48b7247617e0\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"08351c8dff686616\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"613d9fc3ba7e3441\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"5c6e71802045736e\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"e7354a04a9a797e6\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"0db299eb85d98515\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"7573f0b759bb4c35\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"750120564b6b165f\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"13631198e5b43d53\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"4422f4d298300f9d\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"e48ba48b5f034a76\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"fca05b6fe85d8ba2\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"f5a3bc4f63199b06\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1dcb0b6b2d4c4268\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"6f95db8412afbe9e\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"afca1ffee347f60f\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"7dd5e279fdf3670c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"95fdc6eb24e36ef1\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"ae29ad11733f87d8\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"59021217cedf74d8\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"7d454b5aa6c992a0\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"6b5d3b8ec64cbd99\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"b118b2f0e35a05b0\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"22a1d77c2d840a87\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"9b2f967ea12565c9\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"835d0273f4b3e0b5\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"51d6f0e0dba6b9c2\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"114175c94f6c1a60\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"1e8302499a7d6de7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"3d734e8249854e01\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"9f0be1dad10ffe76\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"6c71949bd06ca613\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"bb6297745ee7d19a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"a8e3e0f3e08891ba\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"978f5343e065cb3c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"441428dea75fb33b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"513d9d7bc7d3739f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"4619834d46efd468\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"1dba22d496053e53\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a207c1983713b349\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"84106fdd77735ed8\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"5587d3a8ecaa55b4\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"3bae200b752ee329\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"81e804195fee2c86\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"30dc64778a15a8f2\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"0c81f01ae2ea2a9d\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"4fd4bd987e1a6f13\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"417c3f14ee06a5bd\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"cd86d88c70bcb84b\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"293c49b9423fe040\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"9824a071d3d607de\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"5f9642ea01c52d65\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"833e2e6e0f5df2d8\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"97d193a8a5fcc2a4\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"958fa25caae0dd21\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"c5c0b848e6721445\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"c407d9c75e07c36a\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"69614319ba6396bb\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"ab8c20fbdcfe631c\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"6922d6ae63da40a1\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"021fb048fd875886\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"102fdbf017c4bdea\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"89145a0ac9fe9484\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"9562d9b50859c1d3\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"190d88ec4f3b11af\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"90ac3207d4155380\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"8676b04548203b4a\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"1f586accb9043860\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"d4cf7d3dcd72cd1d\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"219bf67a8835bcaf\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"7c46822cc92833e9\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"e03300678e61750f\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"d088afe5ae048574\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"a782376756c0dde4\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"8a2117f6585d05cc\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"950f9e5baa802349\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"c09f0bd8884d2673\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"95c45de48bad3de3\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"c9f56b047aa572e6\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"b23a454cef346bd5\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"dd93f0639edb2554\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"3c4c81ef5fb22169\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"31956703238eb310\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"265fc48355260c8a\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"c64234fd9da95059\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"537e57dec1c175f9\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"909f5b6e28700c7d\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"6b6e194d9cccb4f2\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"df9859d70c096232\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"bc43a993c02f7731\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"a3edb7fc2f9a4240\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"52a56f700d4c70b3\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"8faa0b657e36e1e9\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"7897176fd73be869\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"b23e555dfb67b475\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"3d7c112d607a40e2\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"9fc48ac532f5626f\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"c9701df1feb5cd16\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"cf156b22021e7073\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"11cd2d513815e93d\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"b0e029db1f51b917\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"1f00ac4c54efea57\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"32b619408870686d\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"549dd03e76d0307b\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"514fbeed9578d816\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"be5c46d23589cede\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"279ecfc585bf4839\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"d2a18d8ccab43913\",\"/knowledge-medium/src/plugins/recents/index.js\":\"c95df4fdf5841ecc\",\"/knowledge-medium/src/plugins/recents/target.js\":\"81896543587fbb70\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"106a3e3e106aa3ea\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"eb10349d2b60a7fd\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"607162ef412e94bb\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"df8e7950cefa0690\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"c95a3caea021e0b4\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"3c292fbb8c7bfddd\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"4c6aa2a65f31eaf7\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"66ce002097af416c\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"1e279ffda648e52f\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"806866d9b5f34330\",\"/knowledge-medium/src/plugins/references/index.js\":\"3f78f20e2a8ebabf\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"80ad5a187da2de83\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"fbe3236683c46b98\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"0b8c84128f442889\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"60cdde9fb2086d25\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"3b7db01888d36918\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"3c8e057889774eb9\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"bfce4c52b7861e69\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"30dc0540565ee843\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"8c3a6fb97a7ed51c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"7f6491ca1887835f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"38d11818ce0a591f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"f4fe181886da154d\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"b7bd0845f2f2211a\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"d0d08f3617d44e61\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"1d3afa05deb49f24\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"f4c62566d78d7a1d\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"ec1e693be5597e20\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"9e42a8bb3f0da608\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"558ea1306afe9aa5\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"4f52818aaf24a328\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"ad0257807506aa54\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"f4572cf1489c1fe2\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"42a8834a38233be5\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"48c60a632b9a071c\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"839e474d7530f506\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"8e105f1f2034a86f\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"e2b8370e7e2c024d\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"b11db06669eb29ff\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"be02eb44c149a001\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"34f6f7fed2559394\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"03b651d25ace6f9b\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"b2a611eb715b5ab9\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"ae725b3d554afc04\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"16be2b84ecfe180b\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"e82987a298df7b8b\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"7dd23701b33f5daa\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"45dfb0b4fa541f67\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"36215caf5ee9801d\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"abe36e881d7c137e\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"129d7f4330e5bc0b\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"b6fc1da3580a328e\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"69fc9178d26d3fed\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"0e53a226c9caed28\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"f8199b95a95f0cb0\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"aa6e8c261124f0d9\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"06bc43baeae75919\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"dbb28d83a7b37156\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"24079ad28e4bfbd1\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"1a3d77c8b8951aee\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"4324011d5dd32f03\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"72329a3723e8405f\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"006ecb28eaac3727\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"e86a37ad8f663331\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"b1a7cdc658f5d83d\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"fc22e6d5e971d05d\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"284964a0ab85925d\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"d540a23522326ce9\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"0c8c6e931fdf0494\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"3679563d241314ec\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a715d1a33912c961\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"b46e83f12f72ae17\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"cf71d870f91e2288\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"98e8f410c1293d26\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"276b4a4d2bb11053\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"57621600db9ea4a1\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"5b9bca16f2581c17\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"494aa7236f68a3f5\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f29731da7dbe25b2\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"f513b45cfead44de\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"24e97d749584b1c4\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4a8cb582e4f3aa53\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"49ab0e77e8b9e830\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"9268e6a0bd4fdf8c\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8085d485834a8c7c\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"21a443b36d0620b6\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"ecebb9e68878ef0e\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"83cb89bcd8883d25\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"dad00b7ddab34c30\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"37df39874196a2f7\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"eb908b7db9480d87\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"01c3d51a97e60432\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"d9853d62632c0ab6\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"915ffb3b93c53ead\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"43e9dd1409766946\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"ed20980faa359308\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"f4a9b40240f2d242\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"202e46a1cd2f2541\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"ec1c9cd1681edfc6\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"2aa529d5633e6c66\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"b44feee15b7d5060\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"27f6dce3fcd4b57e\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"a7a24365db423ae5\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"555b27a8471050bd\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"aee5dc62fac643eb\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"2019bdbe534ccab1\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"24e422692e7a6dce\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a3833953e1ded20f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"70790858fa82eda5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"c44561e1206586da\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"4fe67d7c33bd6909\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"2c54fd0cccd0b8b0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"4e66edcd31a7a659\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ed9e52270680bc81\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"98fe503696330aec\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"4f9c40ed96981255\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"7244d6e0786c8c8a\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"904efa85acf397cc\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"493102f578f01c09\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"544754ebaf2c0a27\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"d771a5eed2409669\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"3b4985397c15c9eb\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"4aae3bd164b283b6\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"69c0158953b6dd51\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"a3df310bbf57de6a\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"9df3e47f51682ef3\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"79821ef61dbf5774\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"2132f83c2fdd9214\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"8f278afe84415f5d\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"6c0408630e0911a9\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"57159cdc6778ffac\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"8f597914e362aeb3\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"af375a4da7ec8acc\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"415c63e30ab04616\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"d5c6950720621fc4\",\"/knowledge-medium/src/plugins/tables/index.js\":\"54b7a88592920314\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"549c703799ac2837\",\"/knowledge-medium/src/plugins/tables/model.js\":\"753e306e33945d5f\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d4e7227d58d9a47b\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"5be9c4765686782c\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"2cf88c79e31612fc\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"5b834129f6999dcf\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"445fe37c5892ed0d\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"7b4304178529b8c8\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"977b4f6670ec8668\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"fa218bd2560f1a35\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"8872e95985270f25\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"f7583fd99885e6ba\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"7ba254b9dbee9cf1\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"015bd30e7cde0214\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"622096f3a93e7e75\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"52d9f47cc3a0fcce\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"f7faa784517e417f\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"9475fb9443527716\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"d423a2d05b8e9b5d\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"9f3cb835b5f9a033\",\"/knowledge-medium/src/plugins/todo/index.js\":\"791784125f1ff55f\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"645eaa214589b65e\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"a99ddbb002cfe5e4\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"37a5111c497d08ee\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"ab472443029bcf28\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"53bfffb3533e995e\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"8a89617ab1e0a20d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"dab17146ee2a578a\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"7ab27f2bd6c2a38a\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"0bb771048afb78b0\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"dc264653d87bc6e1\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"42171f73bd2cb6f5\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"75edbc5c459b9c5b\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"928d9a7e3c0fc858\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"4a0f9921ccf7fa45\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"a23b0c20fedbf128\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"e7dd63fa5e72c38e\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"b96ddcda3c8383f1\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"06483f1233a0e6c7\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"fa803430e2044696\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"be8fea3985da3ef1\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"23191c1ac0b00c00\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"71ca28be107ce168\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"439e8983201bfbef\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"9f6847daa6ae6cdb\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"7b6c953f20ebc0cd\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"a88f0bac14fc2b69\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"e796f8747289a2fc\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"c22ca0e84971229f\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"a80dcd45660e3bbb\",\"/knowledge-medium/src/registerServiceWorker.js\":\"a28ba18253fd3804\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"bbbd204685e77664\",\"/knowledge-medium/src/services/accountSession.js\":\"2de5e933d8735e53\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"d49098e38c84025d\",\"/knowledge-medium/src/services/authStorage.js\":\"09885e2aba5ad85e\",\"/knowledge-medium/src/services/powersync.js\":\"3c4ea830c5e84014\",\"/knowledge-medium/src/services/supabase.js\":\"419e813e3eefd81e\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"750e7195624a604c\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"aa6c6da50945edfc\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"fae88535a7e19ff2\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"99d48280fef4899e\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"60c9cbd5e244c4ab\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"c94aceeb0eb1bd2a\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"595907f4d3a182a4\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"9501516d008d0406\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"d001dd10c32eb106\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"15434d763140aa81\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"21b1e36850ba3b0a\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"066d067b1bb21fd1\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"c321db6855c79690\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"26791b662cafc66c\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"6d117c950e0d68fc\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"4714bb8d8ae85a25\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"29d980d37f12e586\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"85258095bac0a251\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"300f4b5fb12d4526\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"ff7a2d66745058b9\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"e1b81e2b0e3cc503\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"79587b4d6630b46d\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b1526a46dbe02d9f\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"2c4e798e63f750ed\",\"/knowledge-medium/src/shortcuts/types.js\":\"967ddbda691c6de3\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"b24f33117b83ce58\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"f7aa6e13f117c6e7\",\"/knowledge-medium/src/shortcuts/utils.js\":\"99ed202c08b9b312\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"812c95c81b31f780\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"4556c7e6aea9c20f\",\"/knowledge-medium/src/sync/byteTransform.js\":\"737a4a645ab12dc6\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"08304abfb5ee2fee\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"d4f0d5dfb709002e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"0b2a80ddf75686a3\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"66ce18d25a419a09\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"ab50cdb90fcba4b9\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"83b30bd22f9e1f6e\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"b10df19a4cd3318e\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"f8f4719ef13ea544\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"9af11292b710ff72\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"14be6b9c8b31301f\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"159af1e94e7deda5\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"2e5873345ff2afab\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"bfd8386b12b491a2\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"42ab6798d4820946\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"4e3a4697212709a4\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"d4b9468dc989b436\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"c3ca4bc5dafa64b4\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"07384ab2a7770e74\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"9d1b5cbae4b44796\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"c2b9c97d01879ddb\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"82dca7c4006096db\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"a746fed0ed9c6dd2\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"02c7087e339d8577\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"3e39e10f1ff4c86e\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"b18d29807874113f\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"19cc6149d033b681\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"dda0f63c0bec88a0\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"ae41b05e78fa244f\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"dba418003e97c94e\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"8731a6c726701e49\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"aa4d9e07cd36e928\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"02a0473333cefaba\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"23a8a61ba4cf58c3\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"dec7182a4b2d6082\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"85fd3071a2b483b2\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"e9a592ab486cfc01\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"7184d051dc4f9c7e\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"7942a32b0c22a13d\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"dc4e54fe9e46141b\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"4a1b917f7eb1f20e\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"221ac8cb73fcc8c8\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"9fdcbdee59c56d12\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"63160bd245b5214f\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"70dc9535c9e8dd0b\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"5a50cf81323a69f7\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"1fe51c11ea27cf51\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"3cd5d4d7f4750c18\",\"/knowledge-medium/src/sync/transform.js\":\"fc607d577fc9d40c\",\"/knowledge-medium/src/themeBootDefaults.js\":\"4f507562c8cbcd52\",\"/knowledge-medium/src/types.js\":\"223625397b77a758\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"166316f4ffad8e5d\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"4ea38c66658cbaca\",\"/knowledge-medium/src/utils/array.js\":\"31eaede8c7126361\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"0899ed413d209d97\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"6ac449f232936d5d\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"d90ffaf72e50a6bd\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"5e79ac68c4f0d570\",\"/knowledge-medium/src/utils/callbackSet.js\":\"2fe2a1a6d47c4e3e\",\"/knowledge-medium/src/utils/clientId.js\":\"3cce9c4e9fb29ef9\",\"/knowledge-medium/src/utils/codemirror.js\":\"1f8a5aaca720275a\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"f91f225ce7e250d6\",\"/knowledge-medium/src/utils/copy.js\":\"9e2508e7e3b0f890\",\"/knowledge-medium/src/utils/crc32.js\":\"665617187129d6c6\",\"/knowledge-medium/src/utils/dailyPage.js\":\"86f53de011ac4c89\",\"/knowledge-medium/src/utils/dbForensics.js\":\"d4fb8c22523e630f\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"01f581290479852c\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"9ec3dfe81a3fafc1\",\"/knowledge-medium/src/utils/dialogs.js\":\"f18e655f40914a24\",\"/knowledge-medium/src/utils/dom.js\":\"7a8e92a7523a26d0\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"48925dc2cce791a4\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"6ef88b4d7879e7ce\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"b5591c87ce98818d\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"aa745d9a8c0c40c1\",\"/knowledge-medium/src/utils/flipSlide.js\":\"9e36c817f3a75d3a\",\"/knowledge-medium/src/utils/fnv1a.js\":\"24ad7c0465ab10c3\",\"/knowledge-medium/src/utils/formatBytes.js\":\"0eb8b6e53d6b4bed\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"9a283c1ac211b1ab\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"0b8896dff274f972\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"20b7831752a88fb5\",\"/knowledge-medium/src/utils/importFile.js\":\"3e1acfd77659192e\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"447554ef49621692\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"b1560331937c0f5b\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e7958bcd79b514ec\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"8fc42393eeed6e3b\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"e372b42bd3cc6a90\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"36644f7541910c5f\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"84afc1b0fbeea65f\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"7ba9ccf28ffe094f\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"c998071669e5f52d\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"c99fddb64322df83\",\"/knowledge-medium/src/utils/markdownParser.js\":\"6ee3844d6dd21133\",\"/knowledge-medium/src/utils/memoize.js\":\"2f556b6288ef06d8\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"c26e00d6d9a86c76\",\"/knowledge-medium/src/utils/nameList.js\":\"e84ced0a4616fa02\",\"/knowledge-medium/src/utils/navigation.js\":\"31c5d9259c7702eb\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"9d553eee584169d8\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"736d66298590b6f5\",\"/knowledge-medium/src/utils/panelClearance.js\":\"f5021cf12eee0a1f\",\"/knowledge-medium/src/utils/panelHistory.js\":\"6a2057b8e181ebdb\",\"/knowledge-medium/src/utils/panelLanes.js\":\"ef2382d3e3678472\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"c610334ae1ed2600\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"1632ca986f5f9cf7\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"a07065703e47c06a\",\"/knowledge-medium/src/utils/platform.js\":\"1e94f65d9bf14b80\",\"/knowledge-medium/src/utils/pluralize.js\":\"92826c2caa84fa4b\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"091a88d40ac5c9d0\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"8c4c5928d971e44b\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"b33a6226aa7ceb95\",\"/knowledge-medium/src/utils/react.js\":\"4776b2163a0231ae\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"1a09b43167faa9fb\",\"/knowledge-medium/src/utils/relativeDate.js\":\"999a47d98ac7dc05\",\"/knowledge-medium/src/utils/relativeTime.js\":\"d4e77f9771cb14bb\",\"/knowledge-medium/src/utils/renderScope.js\":\"a7fd7732ab7e9095\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"07d31ca7abab1009\",\"/knowledge-medium/src/utils/routing.js\":\"86bd8f8d1345a4f4\",\"/knowledge-medium/src/utils/safeMode.js\":\"bacd91442db83950\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"c1d7e03e39353ba7\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"024505a007c5c508\",\"/knowledge-medium/src/utils/selection.js\":\"849bc13ab60a25a4\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"70643c3cc5b1d8d7\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"695f51b995aeb901\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"cbb4731bb0e7625f\",\"/knowledge-medium/src/utils/state.js\":\"b0ed95db6046606a\",\"/knowledge-medium/src/utils/string.js\":\"847c814ac5d30b48\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"7930ae5c5b429f6b\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8423ae7ffa378646\",\"/knowledge-medium/src/utils/toast.js\":\"2f721a67a1c4accf\",\"/knowledge-medium/src/utils/toggleStore.js\":\"0899c3bdc6f933a3\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"2135326819916a0c\",\"/knowledge-medium/src/utils/userActivity.js\":\"bd7cf65d35d236b6\",\"/knowledge-medium/src/utils/viewTransition.js\":\"e18f60f4e5e53b44\",\"/knowledge-medium/src/utils/viewport.js\":\"23524fb882ba7775\",\"/knowledge-medium/src/utils/webLock.js\":\"f3068618e8bcd71e\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"692ec0c30e9e8d5e\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"cee8b649304498c7\",\"/knowledge-medium/src/utils/zipArchive.js\":\"4bc6975a84682e9b\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"43482e27be5dd668\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"0bc05196324f5e13\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"9c53a27170cc0cb8\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"2034a5bd989e175c\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"68b2a42da616bead\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"3733eaad4854c7e3\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"804f143322b2d1c0\",\"/knowledge-medium/src/vendor/react-dom.js\":\"a37160a73282ba38\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"ead615c49e6d3c10\",\"/knowledge-medium/src/vendor/react.js\":\"93f133dcfdb5d771\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

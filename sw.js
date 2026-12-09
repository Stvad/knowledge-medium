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
		buildId: "170e59ca5f22-8d871b52",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"9a96b5bfb404a1ea\",\"/knowledge-medium/index.html\":\"9a96b5bfb404a1ea\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-BAu6Fstg.js\":\"5b64e322f8ba79b2\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"47b6314b7bb6d604\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DkLTLXkq.js\":\"e8b1713d94301c1c\",\"/knowledge-medium/chunks/FacadeVFS-QxDtUVA_.js\":\"d4ce24ee91e08a7f\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-wst1Nxds.js\":\"78a6fe352180ae4a\",\"/knowledge-medium/chunks/MemoryVFS-DCLditIH.js\":\"c212255f9bfd31d7\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-W0qrmSBt.js\":\"b8cf8b0258cac57e\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-qPLqtz-L.js\":\"6fc856ba671fb524\",\"/knowledge-medium/chunks/Preview-DO95L72O.js\":\"e7a6bd8bacdcfa8e\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DZt9SF91.js\":\"c00610fb22619540\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-DzwSb4Og.js\":\"c5c9e33ac8061a3c\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BrdRxa3K.js\":\"b1137f705bf2b5eb\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-Dp4t5Qbg.js\":\"314bb30a0712a9eb\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BdUkwcTq.js\":\"ea54cf9d298e53b3\",\"/knowledge-medium/chunks/react-By5JY3F8.js\":\"13d0ebd948132abd\",\"/knowledge-medium/chunks/react-CdnmA2Pf.js\":\"e9fc1b660bfd9bc4\",\"/knowledge-medium/chunks/react-CjRHzJ8h.js\":\"556a67b4fa58a59a\",\"/knowledge-medium/chunks/react-DSsDtIW8.js\":\"6c9553acb0851b5f\",\"/knowledge-medium/chunks/react-FgIG46GK.js\":\"7a3299d2008545d6\",\"/knowledge-medium/chunks/react-IZWUHz16.js\":\"0eea89f35daf2302\",\"/knowledge-medium/chunks/react-ROuQd-ky.js\":\"ed0541ac7339f4a2\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CkQ2y_gw.js\":\"387e1045d732a792\",\"/knowledge-medium/chunks/react-dom-server.browser.production-B0PLhyG_.js\":\"d7b7f0dd36c568ef\",\"/knowledge-medium/chunks/react-dom-server.edge.production-D8U1gMAd.js\":\"a00d0e3345a15927\",\"/knowledge-medium/chunks/server.browser-dA9Ra7Mo.js\":\"218ed90422d03f4e\",\"/knowledge-medium/chunks/textarea-cWQ4y0S4.js\":\"ce3a430e5544f026\",\"/knowledge-medium/chunks/ui-DunSqNpY.js\":\"87c2a17c46dc91ee\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"78d7d09c2b317e98\",\"/knowledge-medium/src/appUpdate.js\":\"f9a1abddb3bcc3cc\",\"/knowledge-medium/src/appVersion.js\":\"a7ad5f7b25baf0bd\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"c0455ebeeded2f3e\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"dd65f49292ff341f\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"0aba89719aaec168\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"8845faca871a3bbb\",\"/knowledge-medium/src/components/BlockComponent.js\":\"58129c16a0799f8b\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"fb3ae8b0848be94e\",\"/knowledge-medium/src/components/BlockEditor.js\":\"2b579928be266c73\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"a458290735151473\",\"/knowledge-medium/src/components/BlockProperties.js\":\"434b13a6948ff37e\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"c2ee9b544a93416a\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"a65c4eacb018ed8e\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"eb4baa86e0d7ff99\",\"/knowledge-medium/src/components/DividerHandle.js\":\"5fe300bca113b894\",\"/knowledge-medium/src/components/DraftEditor.js\":\"f6adfba094fcf71d\",\"/knowledge-medium/src/components/GutterPill.js\":\"f47bc8a2301c842c\",\"/knowledge-medium/src/components/Header.js\":\"b772a8d77c688d8f\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"ab9000bfaa984d0b\",\"/knowledge-medium/src/components/Login.js\":\"9aad018eaf1ba4f2\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"8df83dcc093ad3f6\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"3046e99cdfbfdc55\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"59307591b2e8e92e\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f8e96a06a475c5e7\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"2d6152476274f3b0\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"a4eb73cb73d4eda9\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"46f546c4ed04f10e\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"707998c70be29266\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"1a0288e0b6fb595c\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"64ed8cc5c541a791\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"f865e1cd139d7902\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"00e4d48f59f4b9d9\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"9be223fbe100d58c\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"f73e651ef11b3b9a\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"6f6ce6d7d9d5c4cf\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"5bad001728c87831\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"2d2471317ee11f25\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"ed2801aca3dbb7ae\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"0d930357e8ca2698\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"d1c33204c5477742\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"86a3d4d5a612fb3a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"2aa9cca8a373d827\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"55f883a7eaad5ddc\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"3b0001e77d69c903\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"575f28c728a5aafa\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"28ae7f0cf7fd27eb\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"28e4f3f8d290e0b2\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"0888e02ef9caf50f\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"53c84f8b3e4dbde3\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"a5f90ee6e7f1d47a\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"77ba17678734c3a4\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"f7e389160837daa1\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"88ca8bff3a33f467\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"19d2047b97531d31\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"2baa788cacc6d0e9\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"2cd57a016413487f\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"e236a0e01ace500a\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"cbd8e60378b368b2\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"43e55f3bdbd5d729\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"7cf3c183d8136b99\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"1163c95b934e7ede\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"12e3d72f1b1e19a9\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"3104c6a063135cb8\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"14b2a763e7c53513\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"5533a42bce1791cf\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"88548eb889b608ab\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"7de81ae26974f170\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"88e0ad379c624a69\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"0e398da644993a85\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"5ec3fdaa83321702\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"e62cf7d2b7f83fcf\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"0b1d5d1f349e2808\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"c983020dab36438b\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"f32f210bf368f325\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"f58634eb1b3ac353\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"34e01f90847fb95a\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"d12aa4b8f000701e\",\"/knowledge-medium/src/components/ui/button.js\":\"1b76a034ecc4f9dc\",\"/knowledge-medium/src/components/ui/card.js\":\"763786f92f08f784\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"a2db2a3805a9c4d1\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"fc210966bd8fd586\",\"/knowledge-medium/src/components/ui/command.js\":\"12ea471066b37292\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"ae970fd61b3e1961\",\"/knowledge-medium/src/components/ui/dialog.js\":\"12209409a5625aa2\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"d2249e837ea7bc5c\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"d795761ab7509ab9\",\"/knowledge-medium/src/components/ui/index.js\":\"f272e0aba0211557\",\"/knowledge-medium/src/components/ui/input.js\":\"6ce28230c4e24cb8\",\"/knowledge-medium/src/components/ui/kbd.js\":\"6699b75b0652e369\",\"/knowledge-medium/src/components/ui/label.js\":\"7f738337a5a61732\",\"/knowledge-medium/src/components/ui/textarea.js\":\"158bc67b968956c9\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"8959d217df0654f8\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"00e0ce603ec4f9d5\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"0866ad90ba93febd\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"97f74b7abdc87d8f\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"e2f9460f84609a4b\",\"/knowledge-medium/src/components/util/error.js\":\"c1ccf0048cfe4a4c\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"2d9589ced071d1fd\",\"/knowledge-medium/src/components/util/suspense.js\":\"a4f3cccf988d1653\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"36fa720de57d55b1\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"35d52f755326d82c\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"e10082adcf55f860\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"03aad393a1f49d9b\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"a13bcc67fbcc965a\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"5e0e05a0787f8637\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"8b3f1e7c140fee18\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"1275847c96f938c9\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"906e4b5e920cbe16\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"158abc64c11fc533\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"3a17b1f6de0d0d5c\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"730bd84f34932edd\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"4857da73b6b4e787\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"0c49b33ababff479\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"0b47b6cc400cccc9\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"a858a1506e46e544\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"84fbdca994e4162d\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"3f4a40ad584ad701\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"91103cea757fd916\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"4cbbf45c2637e524\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"f94cb0099f08f851\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"22a6c63a65694669\",\"/knowledge-medium/src/context/block.js\":\"06909aa8fcfd9def\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"37295cdecdb73ce2\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"ca33863d3ffcc6eb\",\"/knowledge-medium/src/context/repo.js\":\"cf002ae7b35de7d5\",\"/knowledge-medium/src/data/aliasClaim.js\":\"9db93c9d64e0f862\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"37a16887133aed91\",\"/knowledge-medium/src/data/api/blockData.js\":\"5274a7d9b540f034\",\"/knowledge-medium/src/data/api/blockType.js\":\"2dbff0a1818ae45c\",\"/knowledge-medium/src/data/api/changeScope.js\":\"e580b7b14f5ed063\",\"/knowledge-medium/src/data/api/codecs.js\":\"59ec5bc511685d29\",\"/knowledge-medium/src/data/api/derivedData.js\":\"3baf8eac500584f6\",\"/knowledge-medium/src/data/api/errors.js\":\"ef2bd850ca6159f9\",\"/knowledge-medium/src/data/api/events.js\":\"d634e2f33bf51d5a\",\"/knowledge-medium/src/data/api/handle.js\":\"7f6f522a1eccdfc6\",\"/knowledge-medium/src/data/api/index.js\":\"ee5dd7e1e36321c6\",\"/knowledge-medium/src/data/api/mutator.js\":\"fcba6d1c2bf9680c\",\"/knowledge-medium/src/data/api/processor.js\":\"e4b174993fa79ae2\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"14c64508e0bf2f71\",\"/knowledge-medium/src/data/api/query.js\":\"5ed11d5cdbfa968e\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"0ef8ff542af1a7e0\",\"/knowledge-medium/src/data/api/schema.js\":\"7f6f522a1eccdfc6\",\"/knowledge-medium/src/data/api/tx.js\":\"7f6f522a1eccdfc6\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"d70f69cd762f3470\",\"/knowledge-medium/src/data/api/user.js\":\"4a038dc6e01bed1a\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"f4d5512508d9192a\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"2f3915ada03067c8\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"474822a052676759\",\"/knowledge-medium/src/data/block.js\":\"f3c8dc3e00e92639\",\"/knowledge-medium/src/data/blockCache.js\":\"f77205e38ddcc29f\",\"/knowledge-medium/src/data/blockId.js\":\"9da3a0175b532118\",\"/knowledge-medium/src/data/blockLiveness.js\":\"e7208c9eb4eccc93\",\"/knowledge-medium/src/data/blockMerge.js\":\"e97e28bb966991d3\",\"/knowledge-medium/src/data/blockSchema.js\":\"c2e3af4b4ad30daa\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"7f1fc6fe62e9e3fd\",\"/knowledge-medium/src/data/blockTypes.js\":\"c15bf6d97731f173\",\"/knowledge-medium/src/data/childrenView.js\":\"fe602e3c558e8e22\",\"/knowledge-medium/src/data/clientContext.js\":\"a9c99e73dfe8cf47\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"c9eedc2e91aa3308\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"bc42b336a4eb8f6d\",\"/knowledge-medium/src/data/derivedIds.js\":\"38c9491bedc6439d\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"c3bd531bb0b0a822\",\"/knowledge-medium/src/data/facetBridge.js\":\"c0df0922de1411a8\",\"/knowledge-medium/src/data/facets.js\":\"cc3b144bf9202083\",\"/knowledge-medium/src/data/globalState.js\":\"25fe855114977ca9\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"441334bc3c99862b\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"381bf371411dd521\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"a8d49d9da72d8927\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"1bcf489890744ca2\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"47a65cf580ded62f\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"d37e4c5008f83395\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"4984d0d99a8cde54\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"4a3ec499246ce919\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"05b701e9ab5b2a8e\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"9e83d622527d311a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"c6604504e8cf2303\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"3dd8c36fa14074dd\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"c254378047acc658\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"273e74707673c46f\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"7d18079fe514ed02\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"2d34fe6d84abf782\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"7c3caaad30689a16\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"add5914cfa0c6803\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"219848c40ecf2399\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"a9d42ae4920942a2\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"1e31e59602412b94\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"cc59803e13b3629b\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"937ee11cc9babdf2\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"ba6f88863970b04a\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3a8fabd987f6c343\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"4ef1a37254e131d3\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"4c97fe0624f50555\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"e47168875fe59406\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"a94a2ca1b7e07953\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"ffaf5d1db1a6ca17\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"6a58f2086b0839c9\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"704f13755c104e64\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"f9e6df82b11c1acc\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"4dd41982fd6b847a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"d6023f0cf2ab8222\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"a1406279ed6c0ba0\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"31f92d54b280d8d4\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"1364312cd6f8b51a\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"aaf31c2a063a2aa2\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"8dac8c909b677238\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"673d600dd704b494\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"58843f6a23d501bf\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"2f62d82fe6d3f187\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"452c456ff5270ece\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"0e54bb19091e46a2\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"0e2fdbe61c9a37b4\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"4a7b6e3975f8d883\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"275bc2c47b326f77\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"69881cbfeaae6fee\",\"/knowledge-medium/src/data/invalidation.js\":\"95aa46e41df8d965\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"84b35905438c69d2\",\"/knowledge-medium/src/data/kernelPage.js\":\"e6cb6e68130a8b3b\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"19908e8062738ae4\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"9bd416e1a6f07076\",\"/knowledge-medium/src/data/localDbStorage.js\":\"e136476f6569bb7f\",\"/knowledge-medium/src/data/localDbVfs.js\":\"19cf4f23de77a9f1\",\"/knowledge-medium/src/data/localSchema.js\":\"4ec1de8744f58dea\",\"/knowledge-medium/src/data/maintenance.js\":\"87cecc06645f7e97\",\"/knowledge-medium/src/data/mergeProperties.js\":\"c8d8bf5a4445ff78\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"cc98a7e9c3339ddd\",\"/knowledge-medium/src/data/migrationsPage.js\":\"76b4bb8f80aac513\",\"/knowledge-medium/src/data/mutators.js\":\"8782836fd86ee200\",\"/knowledge-medium/src/data/orderKey.js\":\"cee96107e5c00cc8\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"9566192ec010301d\",\"/knowledge-medium/src/data/outlineSurface.js\":\"0d0297e1295a658f\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"bda5bb7a93ae6c1b\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"c3ebb2c4e11ed456\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"87ef0baa40a1a6e1\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"e5474289627fe939\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"dc8021e1a0c093cf\",\"/knowledge-medium/src/data/properties.js\":\"b3f29ab46137ee2d\",\"/knowledge-medium/src/data/propertiesPage.js\":\"227ff027340b7b33\",\"/knowledge-medium/src/data/propertyChildren.js\":\"c73ef6e35895d3fa\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"25262941d139fe47\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"be1b193fefe02ea3\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"36dd6b9d1f84c715\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"a8fc5049a71c5529\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"aebc6d9688f6ce78\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"ff7befcd3d509396\",\"/knowledge-medium/src/data/propertySeeds.js\":\"db05425097c01307\",\"/knowledge-medium/src/data/recentsPage.js\":\"4386b550d8de9f90\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"88770b544b9568d4\",\"/knowledge-medium/src/data/referenceBlock.js\":\"21a0856b44e5c286\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"9cd2d3b10534120d\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"10db5c786f97fcf2\",\"/knowledge-medium/src/data/repo.js\":\"da2eebc5e53c6ac0\",\"/knowledge-medium/src/data/repoProvider.js\":\"75e946cd5543f7d4\",\"/knowledge-medium/src/data/rowProperty.js\":\"2af4bbc4cccb52d7\",\"/knowledge-medium/src/data/searchFilter.js\":\"3007b950fe1af85f\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"95edc5809e703040\",\"/knowledge-medium/src/data/stateBlocks.js\":\"fbdc066e74741945\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"c58841c5e3ce859c\",\"/knowledge-medium/src/data/structuralInsert.js\":\"4db0e2c714881e7d\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"70f2ef7430e9d7dd\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"026163ecf923ebd9\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"e2b6d780c8b28d07\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"5f671258e74f1069\",\"/knowledge-medium/src/data/targets.js\":\"b290c45cc6f8988c\",\"/knowledge-medium/src/data/typeColors.js\":\"c75711b489afa85a\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e2a9988fdd587dc9\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"4a5df4f9b35a463e\",\"/knowledge-medium/src/data/typeExtraction.js\":\"2b80a5102bae2df2\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"19f37a6a5a63c5d2\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"3fac697bd731417b\",\"/knowledge-medium/src/data/typeSeeds.js\":\"21fdca868a38e8d6\",\"/knowledge-medium/src/data/typeTagger.js\":\"0eb6d712b4d58d4c\",\"/knowledge-medium/src/data/typedRecords.js\":\"7da175c931384789\",\"/knowledge-medium/src/data/typesPage.js\":\"4583bff6ae02b3c9\",\"/knowledge-medium/src/data/userPrefs.js\":\"2af8ec5b4db0a266\",\"/knowledge-medium/src/data/userSchemasService.js\":\"5ef532c648c8a8d1\",\"/knowledge-medium/src/data/userTypesService.js\":\"a40846f2bed12a47\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"1fc139bb827689ef\",\"/knowledge-medium/src/data/visibleChildren.js\":\"76461fb585b25e3f\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"b9958bda02e79459\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"7f1bdbaeafa4c7d9\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"71a59180661c678a\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"4ced4f7206605f14\",\"/knowledge-medium/src/data/workspaces.js\":\"c82c4e1649a6fcdb\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"2d98f7a8d2bf29bd\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"3aad2d187128fa62\",\"/knowledge-medium/src/editor/atTrigger.js\":\"4214539541909d3b\",\"/knowledge-medium/src/editor/autocomplete.js\":\"5c678992f42a28f6\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"ee839cdab3202ad8\",\"/knowledge-medium/src/editor/contentFlush.js\":\"8f2f02bb5f18546c\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"de23ca1ce19d9a81\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"96da7489682ef759\",\"/knowledge-medium/src/editor/insertImage.js\":\"1c5118485b96e6d2\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"010c45431655e5a5\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"084137908b1b8e0e\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e3ce2f86f5c1e8e0\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"9f172be4506a09a7\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"af6d9d89c3cec774\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"0a093503215fd168\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"3bbff256c75e6d7b\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"6cc89d5b8ee34893\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"81a34307a9db3200\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"503d75bd9a856036\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"feea1d2d3c9cb501\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"77a17ca967c49b62\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"98f7476967be68ef\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"0c7a0bb9f884dc17\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"9ce8712337039055\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"0542122c63798a2e\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"f503bddd5e709efb\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"4de2b82fa18d74b6\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"796d67d5033fe096\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"c3a46c4bbcd1f48d\",\"/knowledge-medium/src/extensions/core.js\":\"b42cabe559da92d4\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"fb0a9e5bf138fed1\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"e35c84916dc6ed75\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"d90c09dc501782eb\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"21655815156ad6d8\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"6b8a9f61d29e9915\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"799fbb7b2bee73cf\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"2fbc6c5d7c8752d4\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"ad68fa9265d14e9f\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"94cc5839052c844d\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"754ae09ae66165e7\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"8c3eaac709f9024b\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"9222ed52b1dc0ce9\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"bb7371a2ea213a43\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"3a20ace3e08a9bb8\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"074a81e748c145af\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"afc6f7dbf20ce7bc\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"c7f7c5a65499c939\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"d7e26b0c930a7768\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"32198d92a0b633ec\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"9e6e292a24b5672c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"d67e5aab3a7db336\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"0b553961bad313e9\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"8c0d50b16e29abc0\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"359d9fa0a51e16a2\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"1ee0d14ebec76879\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"a7445a58361e223b\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"ef43b0189f085196\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"d24c6094a391b913\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"aa12ba80da9ad12d\",\"/knowledge-medium/src/facets/facet.js\":\"e758e7f70f15f98b\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"e5c696367ab5c3c2\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"41168f4f701b6ce3\",\"/knowledge-medium/src/facets/togglable.js\":\"f4dfe12ac31d1c05\",\"/knowledge-medium/src/facets/variantFacet.js\":\"b44b326389017244\",\"/knowledge-medium/src/facets/verbFacet.js\":\"eaa3712d302578c2\",\"/knowledge-medium/src/hooks/block.js\":\"1bb6cce52d204130\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"4906ad11d36f9a91\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"1a8ead4ca93c866d\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"265ee49ab2b939e2\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"bf1d170b4f4a9c97\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"6e386281b28775c0\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"60393e4e531a4fec\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"e61015a5e7b8d69e\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"b904dd76590c0839\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"e1f19ef3048c152e\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"61e109a355e1784f\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"8819d4dd9ebbee1a\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"560ffcedcd5173ff\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"a45622f24839ac82\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"9583b2e2735c069e\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"0be51d583c6fb514\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"5e9c892988375d0f\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"91518276fe957113\",\"/knowledge-medium/src/lib/utils.js\":\"caecbc0dc0bb98d4\",\"/knowledge-medium/src/main.js\":\"19023ae2a946e0e6\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"d421356816924d76\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"c474ccae8a35b6bc\",\"/knowledge-medium/src/markdown/context.js\":\"47da0e4bbe8b3894\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"4c53cab6e068a5ce\",\"/knowledge-medium/src/markdown/extensions.js\":\"075ae1693793e215\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"2c38a9203698b446\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"b6a2135e6147e779\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"6261b90c9dacbb2e\",\"/knowledge-medium/src/minimal-editor.js\":\"0a7ba9bd90de31be\",\"/knowledge-medium/src/paste/armedCut.js\":\"b4743970e4c39eae\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"ef19bd1f56f15257\",\"/knowledge-medium/src/paste/clipboard.js\":\"e5029debfabc92e0\",\"/knowledge-medium/src/paste/decision.js\":\"9545453841b45ce6\",\"/knowledge-medium/src/paste/operations.js\":\"b57198e4dfa1af71\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"4d44cff27d7515d0\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"bbfc13e2d220e9fa\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"44f6ddafb2b5105d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"b0f5d88533215524\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"72818bba5cd92593\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"9ea47aa12de040e7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"ad5af6c189f3f6cb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"d75d68e71f129f5e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"ad04ad97f1a9083d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"93df09f9395a8244\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"2807eebfd31ceb77\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"494e7445d4766c54\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"471a4d99e8a9a36c\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d715faf3abe12a88\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"721988370db99133\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"f3fcde43af61c85d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"ce09b18c72973ee1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"6f2b3721c7f1ad42\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"dabb7f5ad26b1db5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"95bd06abf90ea87a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"2d52eb3291a353df\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"fe6156bd53721fec\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"ea2b299464fc5b6e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"5bff9b38ff2f04b6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"ef995fb0e38de94d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"82e597d964e75064\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d3f6e2a639c3b32e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"be37adf6e2f49a6d\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"4d182265861e8f65\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"b09802bcee8db288\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"6380317cce4271fc\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"4d90defba0272f8a\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"8eb5734642b4120c\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"3a91e182d6fe8b5a\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"14e22741ff7e7f60\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"79dbdb3122dcf747\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"badfe5d50c200312\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"e09e0bb7c2ce3b95\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"b6aebb317d27129f\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"e482da2b205c9db0\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"6ba98c30e5f511f7\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"429643c790ab8004\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"06da31ea2b22a93b\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"bb3644c3d758f05a\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"f7144cc34afb4be7\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ac9259ea16869ac7\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"135a5b6123d7c0b9\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"06a792f0fafdce2b\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"4abfb63960d9452f\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"266b52503215876e\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"ba3107b54aea01cc\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"569b6e832166daee\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"3335e691252688c6\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"3a7b0658977a90cd\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"8b31ba118876ccd5\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"efef36328b415482\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"baae6bd589e36163\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"7ab2052066ee06c1\",\"/knowledge-medium/src/plugins/alias/index.js\":\"83efe4ecdb85a00f\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"4843b46d7cc0a29e\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"5f0fa9e5c45b84bb\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"17dbf846b9056335\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"59d9ec9257f24616\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"973f732ce8763c6e\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"0af0cc75bd5d7829\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"216c0310dc34a0ca\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"90347d2da48d2167\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"a3c4e0fb8ec9b1f2\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"2ae96fc648fe826b\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"aabfc1b5a9cc449a\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"dbd3a0c09dcb519a\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"09ca5f60871d6ef9\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"9bd1e3d112136ee9\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"413bd2ed62960844\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"f0417c6bf9592d58\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"d00846ad0c8bd188\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"af7a8e2d50b3241f\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"8c32b14e3600bcb0\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"a3b36e3193a75475\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"04568182c4303db9\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"6fa2fabe18d9368c\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"2e50c84d240ca4c8\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"a18115bbb4baee01\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"39f3a0c0ac823e91\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"16faba068c154f0d\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"69776d51c765988e\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"03ee85382df94e0c\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"dbc9dae341dcafb2\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"293c1365c4cbd51c\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"ebf7fc9b3b55887b\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"b7478c485af12f1d\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"08dd89699d74ffe1\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"fe43d0fee3718c63\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"f425b13a240488a2\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"a6e0d3a80326e498\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"434ede1c103948a9\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"d0b7fafbd0d6c567\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"ce16f24bf2307c9b\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"71ea19c2070253ad\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"04100c87b1cc2b41\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"fe7b95963800c18a\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"76e5f0fb400688aa\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"817903c1fe741320\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"ff54b95b6e8595a6\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"83360df32fe072e6\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"b93cfbcfddda58b5\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"1d55dc53bf74a7da\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"7eef10e00afe36b3\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"b94b0079c8f936b9\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"5725950d2ad3892c\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"c2609ce7eb2eff15\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"c3b05d7f19be0387\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c6a39e3101dbd4a0\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"408f28031f3ce2cf\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"06995c519c0a1391\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"c407e6a24c875a8a\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"894d449454ba0d06\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"ae7dccd3fdcb153d\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"4cc8f015fdb3f74e\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"67af4899ce6fccb6\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"3d5cef86ecf9f2e1\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"d708f4f575c4b9df\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"47c3aeec5acce529\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"902ce407d8ca1270\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"b9a9896f7c0800dc\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"14a1216cfbd11df3\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"6253cb5a92ac9057\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"ca7bba36448cbb0a\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"b2334516b9c54f0d\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"ee8431f735147e6e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"893cb35d6640377b\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"420f5a328c37cf89\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"585ad5f8a84c0408\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"27259507a3aca278\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"b2bbf5e562d5bf0b\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"d783ff4ca69b8552\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"e5c8950a51f5a8ef\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"6f84253625d221bd\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"0684fa6d625e8e37\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"c88875bab8a957a0\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"5314518387b8b5e5\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"0928e2394fde3ea4\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"f69cdf84a5d788d8\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"65e0192af8469750\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"9fd23c645d66be38\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"18fa7e51ad0fe633\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"c7b6b773e452be79\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"a96330fbef864a1c\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"880df3fac0455593\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"4af355dc7e69a9e8\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"06f68a030b13d883\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d23a2566441f8dd6\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"c71049fcc32e57b0\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"ee4dde721a89a395\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"528583eb31668642\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"fcc3cdd6f014be43\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"ff4ca42f11ab236d\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"58c9a31394bccd3b\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"5e26c99169b955d9\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"9683f757626dd926\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"3103f62d94c650b8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"000278472ff3719b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"7c02edc5ec48d868\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"d121e29e0af4a678\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"4ce1f3d11fb41d82\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"43e7ca7b45994585\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"eded21401a1e28b8\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"4c6ff4fe24e44c82\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"b3a8bbe27df51ba7\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"17189fdcea960113\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"c3a28761ff0fd495\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"3dca1050bbcff509\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"191fa8d33346abd9\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"6f63ff442abed35a\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"293007e618ef38cc\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"0e92f191df1ae325\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"96f495a9f291f3fd\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"509e60d1afcbb0dd\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"058c6260587a0fe8\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"408d26955f9e977b\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"31b83963b727b7be\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"0984bfa3c1d444b3\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"648307e4dcb287f5\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"73e88311459d3792\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"263c107d0bf3f1e1\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"4ef40c5e5ce40e71\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"c95ff1dc52392a37\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"70b4db50aa1df532\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"1dc66ec08416501e\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"f8674eeb0443dea0\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"169238018aa33ab8\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"56935883e28b6eb0\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"24f5d9f90895dd31\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"00ffea940c404558\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"f94b5e5e47f883ff\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"6e3b8a59eaae70ff\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"1efe1ea68617f0c5\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"cffe68c06ebd630a\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"bece55b1873ae0ae\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"50856532372e66ab\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"c0aa36cdf177445a\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"a13f103df7e840e6\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"13bf03fde311ff30\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"84c82d30474cfd27\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"3378484e148e7ba3\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"aa3819485b2f776f\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"b321a80781869eaa\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"d80b04d590783da5\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"79c3d1429f43f220\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"ff2de4d9aa1e9aad\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"6d2670282db85ab3\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"514bd7b5bf155d8d\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"4479a7ac9ce1fbb2\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"b0ad324364834dfd\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"cbd01caf55602a16\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"348c683f016bc5a2\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"ea36d9fb526469b7\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"8bee70c7c5a40f91\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"e4f3a19c3f75dc5a\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"9508d6a75d468faf\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"f5497803ce6db27c\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"1e8276828fd57c5c\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"e0f235dac229a193\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"4e30d2dea57ae10f\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"22cc6a2164a29ffe\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"aafd8b19f7cbd5c1\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"dc838ef64b3e580c\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"55738f3d040865b9\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"558709e4792235fa\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"12c3dbf08efd285e\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"099e519a964baf11\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"9b19a24f2f2a9f56\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"672281f7bdf9a843\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"1eb433dc285fbfbf\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"06e3c713adbb90b3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"2c0f0b058b5853f0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"c60e212604f06796\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"2f007d3f18db5206\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"ecb0e018f1be5146\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"44c8964aec2aa93f\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"bee66cfeb30111e6\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"cba4eeeb498c270b\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"77a25971263ce871\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"2b524fff7e53da63\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"f80254ec045e15f6\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"bb1901d10e5d22b3\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"62969ab6c9863ec3\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"9af6e0ac330633de\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"cc807fd43a938912\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"303a47a9b352ee66\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"4847661aaf20dfb6\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"11de95b0e4e97c7e\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"3cfa4cf879051aa2\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"9f8291af1dc5f44c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"f7037de2bb0443ec\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"31a58b6dca2ff1b2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"e700c43cf4c2deeb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"cb5f649ca1832875\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"514d251365fef0ce\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"d157b7cc48975176\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"a914d59d177b5192\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"ddc98f51af89eb4a\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"8acca9f9af8e16b4\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"61438b3275a19dc4\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"e1c5433480754f27\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"ddb465fe84902321\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"19300cea69d45464\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"09566877267ab274\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"a713d330f2cf1e41\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"b0cf626bc52ab331\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"b60e486d1fa0da48\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"7216c2f883b20c6d\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"c3f9b6bd9bfa0d3e\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"1d1afb016d658006\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"fbfe26cd20b7ae9f\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"ce44faa562ff2735\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"a42f2106f1838552\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"dbbbb60b7917d9a4\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"5c785a2b3de8135f\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5c65ddd9f6008937\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"8da2d89e883ed901\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"3904c0467d3e293d\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"7357defccda9da74\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"43ffef4b80c3e486\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"f0fea224b92f1735\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"6f624f1351b8a376\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"f26a5c002b18140a\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"5314bdb2a0023af8\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"0e0dc467005a16c4\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"5651383203110608\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"b3c5991ea7d65f50\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"cf19055e2d9f2968\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"1e0ab6110ac9fe91\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"afc2a8c17088f81d\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"1532ad3c685b51ca\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"4bc422c99f4289a7\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"c8be239bb839b64c\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"71efd87ce02dd3b6\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"dc54a7aa8b0050f5\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"52af6c88033afab5\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"5aac0d63d2974c9e\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"1dcaebd608472a7c\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"128c7fde702766b8\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"d8998ec4f04b71ce\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"1550ae67ed2f1403\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"27584bfb3899e6e8\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"00a8fe3d70868fb5\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6898f3acafddc8eb\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"56ce68ee611a7a26\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"42e99d77751803c1\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"1f7e9209b8c078b1\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"a4ad069474372d7f\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"0205d234a7662d02\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"66a5687a11a40cc7\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"58151f8325996093\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"83e042bd2c9f2b00\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"fe7a93508fb43b3b\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"07d1e310144e6c0b\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"aa38fecdef47735f\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"df08fd83235b8fef\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"93def9e61c1aba98\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"cec04a85c628af2d\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"5b4731fa4f2653f8\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"c2d0ad664e3b492c\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"94e900d1530c1f33\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"cddc7589141c2d25\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"23f55c82bd0476be\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"9221ba9e81319eab\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"c5106785e8165937\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"a960504a7c6eba2b\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"b303854085ef7d50\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"e0c131aa53101783\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"3c9d5f36df51b4b0\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"cdeb91a3367db707\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"ea53528dd3fca276\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"b3c4c8f780bd6e37\",\"/knowledge-medium/src/plugins/geo/index.js\":\"fb187c3e6618dca4\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"5326f466ef0b4d5d\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"df7f38a7d630ea00\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"770bc2bde8db4beb\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"905c84b28d05b4aa\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"6bd9b120cbd3dda4\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"b9f2d41205097077\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"1167fa46e3b81ca9\",\"/knowledge-medium/src/plugins/geo/query.js\":\"5f2a17ace9cd8426\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"71a9cc802ad677a6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"1bd687ddca5befe9\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"609e57a3a1134fcd\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"bc716aa87436c04b\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"4a2b048b687f961f\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"1768f95317aa8bfc\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"4748ca1b4bd8ad50\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"3160bdd879f9bd94\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"8277877982cbd566\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"e6714be60a40b38c\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"47c5bef5f1c6cb49\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"df5606cc0cd9a7c4\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"ee8775a524d2f4c9\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"efe6ebafcf26acec\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"d7a9d342a3441767\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"8b6fd69e1bf2e7af\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"36070d3b7919aea3\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"04fe84cf8976b78f\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"4ce02597bd16ad13\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"c074e59a297a07d0\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"f7ae8511b2e43e84\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"a6882c61f608e46a\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"3290674059f6c389\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"da701ca1a7fe7a92\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"b41f2eee6d71d186\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"f3422a7677441571\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"3cd65f10128c6134\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"09a5aaddeef67219\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"079e810962295ec4\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"76fe431b91cbcc9d\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"98918cda2c6d92a4\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"1ef5b7d70669e0ea\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"14fa90297b57f9a1\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"bb3eeef64904d048\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"23c7a19c789cf555\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"dcf4af4bba70c432\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"ea600cd471fc382f\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"9dd81344f1a07895\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"d49179df2232a9e0\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"e3673dbc91323d95\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"21fa6b47b373dee7\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"072520cd54dbb87d\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e38080ab67f62896\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"7aabd63519bc4229\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"4e3e7dbf936e7c01\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"8b7d78f4bcf5e71a\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"1f86a7be008e9977\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"ad3bd0e0228c75a4\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"b51d6d53c6c6517d\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"a7e3462da93dcae1\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"e45fc4056bc8c8a1\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"e283821c69e1b9e8\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"ee77e21c96cd9dce\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"fa8de7de67d6cd74\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"d4f762297550a980\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"875289d826263051\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"ed47bbba80e138b6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"7b414e4b54e35cc7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"2a50be87af9da716\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"9e48ae643e8c0576\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"3ac34f5b917e2f90\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c1d3b3f077b132af\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"4a4340bf645602fa\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"f75232f7443f116c\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"e3b8c7412c9e9c60\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c9db0f3f1150c23e\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"70455a461d02ebee\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"d715a279f1137339\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"a001d33ee693a83b\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"73922cc195ea88e2\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"30577825f618be58\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"48c1facaac86e52e\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"5ef415659ead65ab\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"87e9054a8f26f7ef\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"83921ab283fb2a3f\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"bcd8dd8300ffe3ed\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"c893b00644a23663\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"598dd1e670bcec0d\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"2b37fc6536e328fb\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"72838f343eb3df7b\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"5390e7e77051c978\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"8dcd7ce244278942\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"95639494a587a921\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"50d06e86c0e1fd2b\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"1c35678792b87526\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"f6c5ece5bcca7318\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"37319aac0a78fbc6\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"01efcbcc3f3ecd89\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"80a84c13cd07b88d\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"b7fc16d517985ef4\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"b411f06e7a2aff7a\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"4a5bd1f16fe922d4\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"1e2ce08e79e19134\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"d1f5916fde4bb988\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"726542ccd13639e3\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"e8211a86ed1d2008\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"f3fcabc92b3e9277\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"082e16bde1c2c10f\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"5432d9a4cfdc47fb\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"dce3e2dc8cc19830\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"df0c7af8795e5205\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"d1c8e773564c7a5d\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"eecf1e55c701ac94\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"e718ef119cd1c25c\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"5adb96a44df59b98\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"6da81d201f352f3f\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"75e62bfaeca0acb8\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"569b21ba42545f7f\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"83bae16ac5ba4fc2\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"eb61a43cc103d788\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"5b8af1ef5e05f2b8\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"d9fe44bbf65fe7d9\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"3a6bf9dd3f472682\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"119d340e91794ce7\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"c05a2385f062a11a\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"23cfa804671fe2fb\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"34fa2fe3f297160e\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2959aa7fdee5b13d\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"327651ebec3bc0f1\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"a55ba8c27c88c457\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"53a459d86567c47d\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"22fe9c32bcec2b55\",\"/knowledge-medium/src/plugins/recents/index.js\":\"40c61d8f7211a6b1\",\"/knowledge-medium/src/plugins/recents/target.js\":\"ede634b01f8a8af1\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"dfd03f3d5e6a2503\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"32d2c019855575f4\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"dd2fd21ceff90f0a\",\"/knowledge-medium/src/plugins/references/index.js\":\"febf5f26618f0ffb\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"ab9c871a3c6b392d\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"11bd9e3fb30292e9\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"cf3c9c209d8986b7\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"e89fbec737b58d28\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"efcf93619635c19d\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"f83a0c55b66efb4a\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"c7840bc1ddaffb9b\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"6cb953f4a32d0c89\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9b8e63e671ecc73e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"d726c99f7edf6aa0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"9cf7bd8efb8c0a74\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"722d18f1e6c6ca38\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"5969ef3e37f29dd9\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"deda42478159f37a\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"1e3d2b7ba7079e29\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"7e27fb1748f94654\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"afb41b4cbfd286ce\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"5a76ff265b4e05ff\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"1d1418c1ff6076a7\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"83fba15f9277ecfb\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"d3f30484bd877917\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"caf1e831f9681a58\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"1878bcaf1530c431\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"6d371709b15529af\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"b1890dca72b70461\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"d2fb844a31883464\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"c763660652b8b363\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"66ed02e9095c0c1d\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"fad4f6c7179cacf6\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"ea7e0cb561f707ea\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"b28708c0bad107e1\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"d62f9519aea8bdd4\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"9e4443f3d6911dfb\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"9aeea8e97b45f774\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"fa27188a7fde2ad2\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"7c55cf28b3119a5d\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"0cadc9311e6d4198\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"71f17ea2d09d3cb0\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"34f109d15332d1e5\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"d062299894e3f36f\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"29677254e19d9af6\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"6c13bd05a277696d\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"3a1ea46e781b95cd\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"bccf95e99ba2093e\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"46753ae978022bf6\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"105d130588c77bb6\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"2175bebf962f13c3\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"12b30bacd3e9565d\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"c424e76d1b5f9b44\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"0584f04fdedbc582\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"747370fc8cf2d3cd\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"316a175b90d74528\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"51104c52718427c4\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"48dc5dcba82a26a3\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"06081d083891e320\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"8e1239406502898c\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"15051b3023e83635\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"eb640736fea55b69\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"712bba8a8dca7264\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f7e786f11353328b\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"9a185cc703d06f9a\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"3d09104e2fc5ac2d\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"1d2625c56108fece\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"23aa390d5ac199f4\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"08a770889675c41e\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"de44199b56c5ea3d\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"178443abd812d99c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"36f5b0075af9b933\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"875a39212ceb32b5\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"85facea60d2454ff\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"e13f53680b09a796\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"892a488a04a21c5d\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"1872bfaa38727ea3\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"2430f2f49e82de6d\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"ff3bda65276e5b80\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"6268816b6c3d89c4\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"c4662875de72c01a\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"d524d3b6b67ca610\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"820c6a91108e31e8\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"9f6fc9aedb0cc594\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"50eb8822103c7921\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"26023b8dc8da2c3d\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"fc1a7df3e39b7ffb\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"ef3fc632cef3ca15\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"1a983eac2a0eb9df\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"7a9fbcd9e5912d99\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"d76add5d83b44a40\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"d50cd16ead6cc67e\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"6c6396cabeed0754\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"e8a636475082f1ae\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"582926371ecf0628\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"9fd51c5d997efad5\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"4a4fd91f4ed14094\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"347081963cf7c004\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"9e3736e8cd445cc7\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"6c34346283d228a3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"e45b6ae7dadf900c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"87d4aa1bfcaffdb0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"f68f8faaecfaa251\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"ce9c81f67e77e99c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"f70ae92f705bc14e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"25e1d33ae5681b99\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"974ba055bf494ca5\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"6c1515c435be80a2\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"d67c1a4a1f6b9ca3\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"4e91d61eb5cca2c8\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"e38a44849ca0e4f2\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"eafff192524a3bd7\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"1c035274197aad18\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a66735701fc8878c\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"72e4af451f8183af\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"a669fd4179215eef\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"1597fec67325d704\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"f10aab4335d4d297\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"c87655403166f50a\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"ee56c02e5cc0d469\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"64a691e365340a91\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"fa63e3b81853f4c5\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"9852e75fec330fc5\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"c6abf1ca528d4950\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"d40d152081dde719\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"525e63c331d0d057\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"3b98b7daa69d1afd\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"599cccfc0c3dd7bc\",\"/knowledge-medium/src/plugins/tables/index.js\":\"bb2c8f3c31830cef\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"aed1fc8425e77363\",\"/knowledge-medium/src/plugins/tables/model.js\":\"407859b81124359f\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"f39cec73cc724fca\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"27f7ee3a43b3bc52\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"dd4fa3fac0adf974\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"0138369883a30b13\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"25225973237a7ddd\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"76b5331ff6ed0a8f\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"f481b69f8112cb15\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"d34d4855d4460c4b\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"3da640372e126f23\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"9d1d0b7f5d2261d1\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"dc857f42bbf15511\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"50f0704a4e62cc6e\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"7d3e4adf218e4469\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"fff92d65a47e32ad\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"09a3f46fde69fe8c\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"bb4bf832a120435a\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"95d9d8c1ee5a107a\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"d90da281ac03a45e\",\"/knowledge-medium/src/plugins/todo/index.js\":\"b235691d7bbbec38\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"c0f8d7aa8019b865\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"975583d2fe14cb75\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"1ff3f88b7c25d7cc\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"c73bd1ee3f37d9c5\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"43cd3c0eff76f841\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"8aed2ec080ab785d\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"e399f0c06c4f2b56\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"93dd09e3d94424a2\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"7ec29f066e0bec6c\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"0140d9094bd81cbc\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"2f373de35975d267\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"2718ca6d9b80df31\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"a5372de0d7a05eea\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"7ae947105439bd93\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"4d6b744505ed32cb\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"b11d99219e466c15\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"04bd61a490ab7efd\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"166e99ebdf757441\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"a87c178c6dd9a75c\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"47773790e1aede62\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"72698c6054c512ec\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"ad207ec0242f2ccc\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"1f1511ff6f82f0c3\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"b628444307f3919a\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"e043c3d90b37eccd\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"8b265cdda24bb276\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"1840f46e7bf025c4\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"71c3afbb8704b399\",\"/knowledge-medium/src/registerServiceWorker.js\":\"0dab6604f4f767b8\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"b73dd872659adbcb\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"7e700afb6703b859\",\"/knowledge-medium/src/services/authStorage.js\":\"6517cb8d3c13a1f3\",\"/knowledge-medium/src/services/powersync.js\":\"ea9d13906b68ca8b\",\"/knowledge-medium/src/services/supabase.js\":\"f09effa80ae0cdfa\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"a8f7467fab97f50e\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"15de12f9f47ae076\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"059df3bdf68bddf9\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"d48c44e548c984e6\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"eec5337d1fffd8e7\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"acbfeb29cb1eb923\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"2dab5ee5a5feb279\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"b4c28e98efefb4a9\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"28b9b7fff9f6943c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"fe82af1267b3d5c9\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"c01efce1105d9ef9\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"fe2d01744e08d604\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"4e91de1490f2528e\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"1e6329d30bcafccd\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"d141e76f639ff4ab\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"e872d04af92202f8\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"0c194df7884d45fe\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"122ad2273d0682cc\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"740f65ed7f8f8d4d\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"73021ab130f7bd12\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"001bf22effe20314\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"442de55a96563e53\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b1979b959c9e8689\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"6ec501313d152267\",\"/knowledge-medium/src/shortcuts/types.js\":\"317dec1daded4411\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"f74ace7f72306119\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"e17c86724b26ed05\",\"/knowledge-medium/src/shortcuts/utils.js\":\"562c38efc921dc1b\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"f7eaf574479d8430\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"fc162ada1f9457c0\",\"/knowledge-medium/src/sync/byteTransform.js\":\"a22be6f4ce050f06\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"8a66591bb54bfcd7\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"ff50fc75c5f1de84\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"73d87964d3222cd2\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"c7e786583ac74b12\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"f19a530c3bed9e7e\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"07ad274008e87c22\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"7b93296151d625cc\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"64757bad278d0c17\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"2dba2c24384949dc\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"af5391077844fc03\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"34cd930e4ea4a946\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"b46f31f660ab1583\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"aa33a7f2c504a296\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"44495d72730d77df\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"53f69116ca22ca88\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"c4c1eace215ea42e\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"40151be95346d3fe\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"3e2e07c1642f960b\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"5f4a3104716ffb14\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"80e86600f2394445\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"5acb2b901f8a4ad5\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"9b16b675c532d424\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"6e4668e40cca82cb\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"d93189fbb44a25bb\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"9979c3b44f4415e4\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"725be1c428859637\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"9a155bb24c87d849\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"90df4c59b9d668bc\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"f9b545f61ee2ff26\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"7f89305be6427b3e\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"a03073bb3a35ec71\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"7c3c8b078a928e80\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"b523ba8957045f93\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"bde5c36ff97a5c93\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"283c3e3db2d330e5\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"887810ecf9b77888\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"bfb3e56aec6904d5\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"4b02d7485f1d6272\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"d82b7d5fd5416790\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"3bc988568b82a4a2\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"1165a563b733ce31\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"49dfa19f61f5414c\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"dc2533a7c498eb87\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"1445fca76ea3af2b\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"5c71bc14353f08d2\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"8788ee1d514b3aed\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"04721f857f4dfc0d\",\"/knowledge-medium/src/sync/transform.js\":\"bc1a4aca459d16e0\",\"/knowledge-medium/src/themeBootDefaults.js\":\"88e691f7ce96af69\",\"/knowledge-medium/src/types.js\":\"a45c09df8b40b356\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"621d0093c7c73970\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"26cfb3aa185d4c70\",\"/knowledge-medium/src/utils/array.js\":\"5077d80fd66e623a\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"e2f8b4b49eb90786\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"b0d15b0a76803390\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"1332ac0a3e928218\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"ea5f8f76d518706d\",\"/knowledge-medium/src/utils/callbackSet.js\":\"5dc3e1f370bd4b51\",\"/knowledge-medium/src/utils/clientId.js\":\"94ff093a24df65a6\",\"/knowledge-medium/src/utils/codemirror.js\":\"f15d5b06c1808985\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"ea92cca1a685ad29\",\"/knowledge-medium/src/utils/copy.js\":\"642a671786087987\",\"/knowledge-medium/src/utils/dailyPage.js\":\"d8ba8eb11c17b373\",\"/knowledge-medium/src/utils/dbForensics.js\":\"530efaa41fa0aba1\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"fc410fd642097119\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"71ccc09079448dd4\",\"/knowledge-medium/src/utils/dialogs.js\":\"3b5e2eeca43b741f\",\"/knowledge-medium/src/utils/dom.js\":\"0048e145b2d2147f\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"9803a571c1114d22\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"ebf4988e668a1eb3\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"80bf1736d2041d80\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"5785dc9b757725c6\",\"/knowledge-medium/src/utils/flipSlide.js\":\"ed21df2382f7c409\",\"/knowledge-medium/src/utils/fnv1a.js\":\"def885ada158550c\",\"/knowledge-medium/src/utils/formatBytes.js\":\"818e05a70ad2f749\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"997f5414fbae08a0\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"9861727bf161aa1d\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"0da4dc0fe1890834\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"f3d243cc3ab0ed07\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"ff8f3d514117b4f2\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"dd40f7f6ea84572d\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"b0b9dda3d5147339\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"e312ec629b05bd54\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"d26e2e74eb722e66\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"55b65661ba4248b7\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"2db26f5ad9e94893\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"0af0465a29dab8c8\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"247309afc4ac5d85\",\"/knowledge-medium/src/utils/markdownParser.js\":\"a5bbaa3feca90c63\",\"/knowledge-medium/src/utils/memoize.js\":\"68878ac7ffad77bc\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"8d539417496768eb\",\"/knowledge-medium/src/utils/nameList.js\":\"4f1ddf379b34e33e\",\"/knowledge-medium/src/utils/navigation.js\":\"ccc34567f8febf8f\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"ff3871b55a9ddd6e\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"49c893af5ad1758a\",\"/knowledge-medium/src/utils/panelClearance.js\":\"7f3b535de2d46f39\",\"/knowledge-medium/src/utils/panelHistory.js\":\"f51dcd6b0b97a1ff\",\"/knowledge-medium/src/utils/panelLanes.js\":\"8ab6b61326ef19dc\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"0a65189bf80316d9\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"b33b4818ad290ad3\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"cc6ea024339d8100\",\"/knowledge-medium/src/utils/platform.js\":\"454e24d73f6a8374\",\"/knowledge-medium/src/utils/pluralize.js\":\"448f653c7c5e07d6\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"39d4828e55c84c68\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"b3e3c7179f4fd4cb\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"2dbadede3938d70d\",\"/knowledge-medium/src/utils/react.js\":\"bf5e5a8288bc98e9\",\"/knowledge-medium/src/utils/relativeDate.js\":\"fab5deef6720c3f6\",\"/knowledge-medium/src/utils/relativeTime.js\":\"4164fe11c11dc223\",\"/knowledge-medium/src/utils/renderScope.js\":\"19064459462ff774\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"7f1fcdc373e69ce6\",\"/knowledge-medium/src/utils/routing.js\":\"1c49a4c804c3b59c\",\"/knowledge-medium/src/utils/safeMode.js\":\"420a6ad6325e09ce\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"b1d464538ddf22a4\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"c17ad722045b0e4d\",\"/knowledge-medium/src/utils/selection.js\":\"3bf524f71316327c\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"0adb977908847eae\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"df2366a7e2828c81\",\"/knowledge-medium/src/utils/state.js\":\"6eb4bc4df27825a2\",\"/knowledge-medium/src/utils/string.js\":\"6c77bddc4daaaeef\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"b1151b56a391abae\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8d57e27bbf15af82\",\"/knowledge-medium/src/utils/toast.js\":\"a518ee3835108099\",\"/knowledge-medium/src/utils/toggleStore.js\":\"9a063c8e74238315\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"24a30f90f8e8f060\",\"/knowledge-medium/src/utils/userActivity.js\":\"625653e5793f511c\",\"/knowledge-medium/src/utils/viewTransition.js\":\"ab416ddcc0b5e49f\",\"/knowledge-medium/src/utils/viewport.js\":\"92cd6f6abd3e4e6c\",\"/knowledge-medium/src/utils/webLock.js\":\"60da421931cc2a02\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"b22c9ddc7a0dfa93\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"cb8292d538a95dda\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"a7638206baf1d9bc\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"dc4eea363464f79f\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"a89d120e15bbe5cb\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"f44452c10f4280f2\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"daa4be55c06ce814\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"b5e91b4003f4ffbb\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"7719cf2896d1453d\",\"/knowledge-medium/src/vendor/react-dom.js\":\"451ed2add2deabf4\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"2d975a1abff893a9\",\"/knowledge-medium/src/vendor/react.js\":\"40a96288c1ca62c8\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "0c2d8dcf26a8-b4d789e8",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"dc67f65306ea9b07\",\"/knowledge-medium/index.html\":\"dc67f65306ea9b07\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-BZ01jHlO.js\":\"6434fec6efa49cb1\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"5f21d95abfb192f0\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BW7pcS_n.js\":\"a7c279b58a6f16ac\",\"/knowledge-medium/chunks/FacadeVFS-44-5KHEW.js\":\"1081eb0f109604f5\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-Dyl64Zez.js\":\"85f8e0b8545564b6\",\"/knowledge-medium/chunks/MemoryVFS-D-y2Cy4T.js\":\"3dc23013002c1bf1\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-C_FCn-OG.js\":\"ad6b5e19a6dc6232\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DLVVqmNC.js\":\"d4f1944a83737156\",\"/knowledge-medium/chunks/Preview-E8DnedUi.js\":\"0c880c1511232e6f\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BXuxhnz8.js\":\"e049c7bba7a15a4c\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-c2OdHc25.js\":\"8f9722c23befd383\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-D1aKhWjh.js\":\"98186d7c3c638e95\",\"/knowledge-medium/chunks/freezeExtensionImports-CCzbax23.js\":\"fefc12328576d040\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BhCJUQ_A.js\":\"6a9e6f03d3aed510\",\"/knowledge-medium/chunks/react-C7pTxGLW.js\":\"c1aea8c2664d094b\",\"/knowledge-medium/chunks/react-CH1ZoSj_.js\":\"1a607f55b9971003\",\"/knowledge-medium/chunks/react-Cz-VccEr.js\":\"799762286cf884cd\",\"/knowledge-medium/chunks/react-DPy8SLN4.js\":\"3fd6f65819f180bc\",\"/knowledge-medium/chunks/react-DT0ENJtp.js\":\"b23a249abeffc8c3\",\"/knowledge-medium/chunks/react-Dp4HCfh1.js\":\"2a1a8487b600414d\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-D8d_rRdq.js\":\"483ba890d0d0bd58\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BXDgOa34.js\":\"7b932f35795f1c4f\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CNfK46KA.js\":\"daf6ae24dd08d8b5\",\"/knowledge-medium/chunks/react-ozfg8S0X.js\":\"b016487b1cd889b0\",\"/knowledge-medium/chunks/server.browser-y6mk1-Mg.js\":\"bf867d2e90eecdf4\",\"/knowledge-medium/chunks/textarea-BwJuUMg2.js\":\"7d09b968d8d1c83e\",\"/knowledge-medium/chunks/ui-DqGzSDOG.js\":\"26e0d7821029bce9\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"f9ed058e70e99f70\",\"/knowledge-medium/src/appUpdate.js\":\"682d1056b29e7901\",\"/knowledge-medium/src/appVersion.js\":\"98a70c9a468c37ae\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"8ad6382ea85c128a\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"0a22f16c967df0d2\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"357eea139ab858e6\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"45bf41a794d14811\",\"/knowledge-medium/src/components/BlockComponent.js\":\"0c26d96cae004434\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"335378ef429ae884\",\"/knowledge-medium/src/components/BlockEditor.js\":\"7e540ec1bf7976d8\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"a258eba6e63280db\",\"/knowledge-medium/src/components/BlockProperties.js\":\"bcd13d4575f36bda\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"289e43cc83cf7f19\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"a8831ab0d8ae475e\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"f39b17d2294e7453\",\"/knowledge-medium/src/components/DividerHandle.js\":\"557ada074d3bec68\",\"/knowledge-medium/src/components/DraftEditor.js\":\"f2f5dd7424b0acca\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"0c7b0a9e3f936462\",\"/knowledge-medium/src/components/GutterPill.js\":\"2f7fda3883c20f30\",\"/knowledge-medium/src/components/Header.js\":\"1e51d2ae0851e818\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"60a57b64fc53c802\",\"/knowledge-medium/src/components/Login.js\":\"f8182318d4bc67b9\",\"/knowledge-medium/src/components/SourceReview.js\":\"c99a9967300bb1f1\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"a01655c0fc9ad597\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"eeac9606f263930e\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"1ee3ec1edcdaccc7\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"c2c62489d4318a8a\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"4ce579265eea635d\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"f1833f9644d4b4dc\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"5e0d12fd33edec8d\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"95974015f7f3e094\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"b63f8675a867cb17\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"9c778d02354ce008\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"8020b5cc5101d8f0\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"1e33052d20d6f49d\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"deb669e9ec3091f4\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"ae643ee50318c6d0\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"39dce9310afa7a05\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"8fe044b01e517596\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"232ea2158a762101\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"9bb34aa59f594af6\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"99c71f367a55b68d\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"8151c44c5f66eb38\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"c6293df3c5366f3c\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"7f3db5fe60afed79\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"26e1c66eac5e5fc9\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"726dd94b87e2baef\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"1c36ae496191ddff\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"32ec365c50f77fcc\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"ad52e410c1ecfbbb\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"eadb070c4316ec50\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"121ec2d7d2a5c1bd\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"213017858864fcb3\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"99dc81f889b07275\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"6115cdbec772e84f\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"ff81c99939a273f1\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"5095b9702cac26ec\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e6b3711975aa4b94\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"984a577725646069\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"753b9c7f4ccbce12\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"83048a737d80d164\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"bd357da77c44bb2f\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"14c6f6605f414cab\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"871cb7a1acdbe986\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"4455f24070caaf0e\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"aa2777b1dec25e39\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"b8bc79039b22a32a\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"0dadda7165fcc7a2\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"44866d65d8180ea4\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"5ee55a69cd8ceec9\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"21c11aa2c4e91de1\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"39b6ef1398ce41be\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"bedbbdabf794c3ec\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"4ade1868d235b217\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"dbf4b5e65c3cd1f5\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"5a1589b92942b251\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"28743203e36b4dc7\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"7a1fbd4025d335cd\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"3205fade584b2be1\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"82671e4370ce3e77\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"2875c0843cd0ee60\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"a0a9a26ab3d71d58\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"f258e6cdaf8cf9f5\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"738adcc5ae2a9868\",\"/knowledge-medium/src/components/ui/button.js\":\"c86b54bfd505a119\",\"/knowledge-medium/src/components/ui/card.js\":\"1f0aa0f75ab5c8d8\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"95132c59ed736da6\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"c912cc5d598b0878\",\"/knowledge-medium/src/components/ui/command.js\":\"c0d751493b4e06a9\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"f054eb8b9a7049d0\",\"/knowledge-medium/src/components/ui/dialog.js\":\"55700eea9912f5d5\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"edf8ee506ec40b29\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"dd9a1b063a7d1569\",\"/knowledge-medium/src/components/ui/index.js\":\"678fdeaec84a0914\",\"/knowledge-medium/src/components/ui/input.js\":\"4f755e7d7e84cab8\",\"/knowledge-medium/src/components/ui/kbd.js\":\"dde8ed792fe04758\",\"/knowledge-medium/src/components/ui/label.js\":\"02063994c62e06fe\",\"/knowledge-medium/src/components/ui/textarea.js\":\"7dda9f5cbac96ba8\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"2fe0c33611a02f63\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"19d7241b1e3e974b\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"a597ebf16d0e7174\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"ebfe8671b2ce732f\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"47bece06c0421bdc\",\"/knowledge-medium/src/components/util/error.js\":\"8ccbdf160f5618de\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"cd4c751d3148c31e\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"982a75d27931c411\",\"/knowledge-medium/src/components/util/suspense.js\":\"2fc8ce177aebe3ab\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"7b8b0246863a53cb\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"8a1e1e3fa3e4f768\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"338914398a0c2e74\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"9296e2b8367ab6a2\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"36d25df449d012eb\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"00c5b4aa907e48bb\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"00e44513a976ec95\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"7e2b995fb4743a6a\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"6d5049d70b936bc8\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"675373fddf6139b5\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ad4a65e04d28aea5\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"d4dbe99370261518\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a2fb4885aab93349\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"ab9a0e27bc3a5516\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"6410e42209c58b57\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"187d9b83979c4660\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"f6a8270ad83ba052\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"46946e4183f1c78e\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"08f24ca2ae93c190\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"5f5809a5c6762343\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"37c878bc4b48a892\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"3d4728923e2b9213\",\"/knowledge-medium/src/context/block.js\":\"646895e5b6b1d17c\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"cd2ff5b1afac9624\",\"/knowledge-medium/src/context/panelControls.js\":\"1927c0ba76e08558\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"08250da90499473c\",\"/knowledge-medium/src/context/repo.js\":\"1bab3f65466c2b21\",\"/knowledge-medium/src/data/aliasClaim.js\":\"da74308332d3e612\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"3ba5c1cc91c6cd73\",\"/knowledge-medium/src/data/api/blockData.js\":\"374b34cc60e7db39\",\"/knowledge-medium/src/data/api/blockType.js\":\"bb040e16caec20ba\",\"/knowledge-medium/src/data/api/changeScope.js\":\"4c903e3abd14618d\",\"/knowledge-medium/src/data/api/codecs.js\":\"618ad0233c708810\",\"/knowledge-medium/src/data/api/derivedData.js\":\"4e481adcd9115671\",\"/knowledge-medium/src/data/api/errors.js\":\"dbf92849438e190f\",\"/knowledge-medium/src/data/api/events.js\":\"b99df4e12bfa3ed3\",\"/knowledge-medium/src/data/api/handle.js\":\"4f8e5c9cf999e66e\",\"/knowledge-medium/src/data/api/index.js\":\"c4dbd09927c7b72b\",\"/knowledge-medium/src/data/api/mutator.js\":\"6a948f0125f93091\",\"/knowledge-medium/src/data/api/processor.js\":\"1d8b529a26c52fe9\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"64c40d34d078fab0\",\"/knowledge-medium/src/data/api/query.js\":\"b41b72ecfab43ff1\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"82454541f45e4fa0\",\"/knowledge-medium/src/data/api/schema.js\":\"4f8e5c9cf999e66e\",\"/knowledge-medium/src/data/api/tx.js\":\"4f8e5c9cf999e66e\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"646690a98caeba4c\",\"/knowledge-medium/src/data/api/user.js\":\"b7d8cb2bea606b11\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"c893226196e10a5c\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"f58144f3ddc7e5f6\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"68a3a347d2af96ce\",\"/knowledge-medium/src/data/block.js\":\"8fb20ffff791b95b\",\"/knowledge-medium/src/data/blockCache.js\":\"8eb765e852239489\",\"/knowledge-medium/src/data/blockId.js\":\"79ca97657e36df60\",\"/knowledge-medium/src/data/blockLiveness.js\":\"0cbfbe859ad73f79\",\"/knowledge-medium/src/data/blockMerge.js\":\"804bb894bfc8f95a\",\"/knowledge-medium/src/data/blockSchema.js\":\"414ad37f19edb400\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"855240e32be24449\",\"/knowledge-medium/src/data/blockTypes.js\":\"5e863fdd97e1f189\",\"/knowledge-medium/src/data/childrenView.js\":\"33098846f53612dc\",\"/knowledge-medium/src/data/clientContext.js\":\"a2d86c68540fa27b\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"40dee1a35e28c275\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"015644a85d7ede58\",\"/knowledge-medium/src/data/derivedIds.js\":\"fe878650a901386a\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"90ce989e13f6781f\",\"/knowledge-medium/src/data/facetBridge.js\":\"685e2ce3bd5bf3b4\",\"/knowledge-medium/src/data/facets.js\":\"7fdc5fbb7bd3093e\",\"/knowledge-medium/src/data/globalState.js\":\"354ce958f87174a2\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"e6b7d9764ebe5e9f\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"afe0616134580fb0\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"e4d7ebdb4e51e173\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"bae156ea62913aa1\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"aa36fe328d83fc0f\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"f403dde969bbf493\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"9d4f05218a2afda2\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"600e3d669edf4334\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"ded4fe5cdbf3f6f5\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"c052fb4e46271613\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"fbff7bf034160a4c\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"b27a0f33ddcd7ffe\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"a467e129234bcbcb\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"9d1848052959898a\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"7769a42371813106\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"c5a5f28fd9f9d3a8\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"f1665765fe55bc0a\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"f428bd46e9ab42f7\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"897d10770b6c5585\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"5ffa482d3bba5d91\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"7887cfc43d659be9\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"d80bde3d5122ea26\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"59d68d38068b4559\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"3dc6fac2cf080da2\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"5462b6c10ac10dec\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"27d48d9db1245976\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"c47f286f9be3ce0e\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"8cb973f251f36310\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"dd45bc4327418cdc\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"e029ed81e7190c7f\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"7187f01dc54ed5a5\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"b1adcbe2e2e0dafc\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"6e12d2ffd329e695\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"268e47a39213c5cc\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"5b8fde07326dc0b7\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"6369e746c585f822\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"8230f1a13a35ede2\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"765ebb333f4f004a\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"3e1d87998f8e9df1\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"44d3e2d04108b02f\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"bdf2308bbdb85230\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"a53e765932f5a22f\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"1e283e9021059831\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"da855bdfe96eab37\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"dc873f4301d5265f\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"a6b17d2c8a3107ea\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"a18ddc241181cfd2\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"42655333b3b034c4\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"f68d31bcd90fe5a1\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"ee06d46c469b2a56\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"8fa5cfb29843bcd7\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"f60e79eb3ad5e0e9\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"20259aaa5c49a5f4\",\"/knowledge-medium/src/data/invalidation.js\":\"06691a2205517812\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"6e1c458ce09429be\",\"/knowledge-medium/src/data/kernelPage.js\":\"5c34746fac01cce1\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"fd98b194efc49f9f\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"dd33bc0fe4290b06\",\"/knowledge-medium/src/data/localDbStorage.js\":\"044586bc2c4f6e33\",\"/knowledge-medium/src/data/localDbVfs.js\":\"a82d83ce21efef7a\",\"/knowledge-medium/src/data/localSchema.js\":\"573d506982f048e1\",\"/knowledge-medium/src/data/maintenance.js\":\"ca90a4b647b55a3b\",\"/knowledge-medium/src/data/mergeProperties.js\":\"01e968999e106d80\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"0e8d4c2695f37901\",\"/knowledge-medium/src/data/migrationsPage.js\":\"d30fed0d37e36688\",\"/knowledge-medium/src/data/mutators.js\":\"a6aaa6a050944a27\",\"/knowledge-medium/src/data/openEditorState.js\":\"d32887618679b33e\",\"/knowledge-medium/src/data/orderKey.js\":\"a96607e3a468a988\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"a8fc2b0563bdd585\",\"/knowledge-medium/src/data/outlineSurface.js\":\"6eb67079ca385381\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"206c001b998cae5b\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"3b1df4b3c0ad535b\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"93b3674b22bf2c77\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"94afb622c0c98e2a\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"34ee2dbde84d6bf1\",\"/knowledge-medium/src/data/properties.js\":\"78756964d9fbdc91\",\"/knowledge-medium/src/data/propertiesPage.js\":\"2c4171867838f613\",\"/knowledge-medium/src/data/propertyChildren.js\":\"9b03d3ffbeb281fe\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"3d97394470cf00cb\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"db28cf73bf4937e8\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"033a2c17b46ae1dc\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"afd4508a1873cf08\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"e3bbce9d0674417c\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"6e1cef9db6320631\",\"/knowledge-medium/src/data/propertySeeds.js\":\"93318d72a06d8dcc\",\"/knowledge-medium/src/data/recentsPage.js\":\"3a2bbaeccb2f7d1e\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"76fc52fb476dee1d\",\"/knowledge-medium/src/data/referenceBlock.js\":\"7a156fdfbbfb6a9e\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"a5ef2d86670799e9\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"10075123d47fe020\",\"/knowledge-medium/src/data/repo.js\":\"79333000c2f50416\",\"/knowledge-medium/src/data/repoProvider.js\":\"e6f4b82578f129b6\",\"/knowledge-medium/src/data/rowProperty.js\":\"7edec88de1810807\",\"/knowledge-medium/src/data/searchFilter.js\":\"8c809ad5a4e9ee61\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"99e48fc60697e78a\",\"/knowledge-medium/src/data/stateBlocks.js\":\"22402ffa1a9923a1\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"e0991db22469204b\",\"/knowledge-medium/src/data/structuralInsert.js\":\"a62fd037050240be\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"e145c0712f8f4195\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"b909f0a4c726a05f\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"d25bf0f017281193\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"42cfe46e6a984c54\",\"/knowledge-medium/src/data/targets.js\":\"b0cc8a4f43c07f0c\",\"/knowledge-medium/src/data/typeColors.js\":\"09232a5f0cf7b153\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"022950875942dd02\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"4eba260fbc417ac3\",\"/knowledge-medium/src/data/typeExtraction.js\":\"d182ae1041f3f850\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"3ee6c2d6302fd192\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"e269f600315708a4\",\"/knowledge-medium/src/data/typeSeeds.js\":\"a6528dd3a94ac937\",\"/knowledge-medium/src/data/typeTagger.js\":\"a67f4222e24f2979\",\"/knowledge-medium/src/data/typedRecords.js\":\"7f6c0093a99b556e\",\"/knowledge-medium/src/data/typesPage.js\":\"f6d64fa107c7b662\",\"/knowledge-medium/src/data/userPrefs.js\":\"73c5b0568718c398\",\"/knowledge-medium/src/data/userSchemasService.js\":\"2c82c2f4c29cec20\",\"/knowledge-medium/src/data/userTypesService.js\":\"87dcc437725dbf9f\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"475878988dbdbfa4\",\"/knowledge-medium/src/data/visibleChildren.js\":\"377ea42cb1dd5a4e\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"2bd73d257ed9aa6d\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"77fc7deb3e173fc8\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"9c485edfa5aea2ee\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"16a487524c0b8a7c\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"c6646d47e0be526e\",\"/knowledge-medium/src/data/workspaces.js\":\"ed98c4a6b6143e19\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"a3ca51bad106abd4\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"5749c1de5f7a8675\",\"/knowledge-medium/src/editor/atTrigger.js\":\"4af4c9f37938b25a\",\"/knowledge-medium/src/editor/autocomplete.js\":\"b7905ca26a1fc522\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"a2d82bd1ff7d4970\",\"/knowledge-medium/src/editor/contentFlush.js\":\"cf70ec147197916d\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"feab63830baebd87\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"69b3ab94f3fcc76b\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"c10fa3ff041d86e1\",\"/knowledge-medium/src/editor/insertImage.js\":\"0813cf128b515d6b\",\"/knowledge-medium/src/editor/openReference.js\":\"e1586308919f84ee\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"b7180fd7187b231b\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"eb88016f21f9e1f2\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e6f5236e3fcae274\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"632a12fab479ba54\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"4a9ef737ae35fe65\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"12584562606ac1bd\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"9a5b5d5f1f94078e\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"79a00632f47a1fa2\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"41745e0cd6c3cd96\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"21d8db3835981d99\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"1b0f12c21d9bf9c8\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"4c96ff6326bdb21f\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"f520493a756fe9c1\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"929764712ff84f6a\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"8b27ae1f8a812738\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"99f6f1cee79a1c4d\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"bf2e011226274e9a\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"476247e452b65dfc\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"474ad9ba55bdea35\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"4ac5bff177174c91\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"b52ead67d4aca266\",\"/knowledge-medium/src/extensions/core.js\":\"a39051f8a1625d47\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"d82054a0002841a3\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"71c7c676fb53c9ed\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"7839b48976fc8f7f\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"2caaaba9626ec94b\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"6bb4a4d2b3544f4c\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"7fd6a0bf24877e6f\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"719c7354de9e48f1\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"45c4e9f72c1b228f\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"3af4dca181431d70\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"496962e676b1adb9\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"fa19a8bf009190a4\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"1c55e88e44c63bc6\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"bf8520a907826b09\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"0a096236c2a15f8e\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"ed6045b4fab577f9\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"4d32e1c5ed7ae40e\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"5c9ee842044597ce\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"07f089d80c2b292d\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"3585ba63b414727d\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"c98f584c6688ee0f\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"12c97c473475ed36\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"b920306291796e23\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"7ec1b9afeb07001c\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"b5620d4e9598b74f\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"e38e7406c4cfb99f\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"3ce1350c39706a7e\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"e64c648c00f98ecb\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"5159c3d2887e067a\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"c9076417557513c0\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"b28d6f6269b59ba6\",\"/knowledge-medium/src/facets/facet.js\":\"c22a120b40c7f5b9\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"39108dd41859cd04\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"404c6250f27846cc\",\"/knowledge-medium/src/facets/togglable.js\":\"4b6d16866bf5805e\",\"/knowledge-medium/src/facets/variantFacet.js\":\"9ece138e25bce019\",\"/knowledge-medium/src/facets/verbFacet.js\":\"fa71503ee3564229\",\"/knowledge-medium/src/hooks/block.js\":\"f51d16e9bb70bdde\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"a8459620c2c37006\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"e4386baedd9e3f96\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"29c2e1d136576dbb\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"ed307e6ac470e520\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"6f1ab87f325fca69\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"15f5e46eb2578bf3\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"2883e7f300f887df\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"4e4dbffea04f6374\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"3558017c43d1c1fa\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"a5340242e2fc1db9\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"59dc00d927ea47e3\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"f68cae68972e10eb\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"d3de27f98ee1d506\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"bd1a0185901abf0b\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"2b47accf8dd8a31c\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"cf0901a58ef0c40f\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"b98177d24a15b46a\",\"/knowledge-medium/src/lib/utils.js\":\"3c68dcca714f8a3d\",\"/knowledge-medium/src/main.js\":\"4e1700a489fe4794\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"26c0050a12d70c9c\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"d67a0cf96769019e\",\"/knowledge-medium/src/markdown/context.js\":\"6d255944b0e00827\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"795c85225bb19af7\",\"/knowledge-medium/src/markdown/extensions.js\":\"cd091368fb268007\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"d88962e6d7c4e0ec\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"712282c394eeab4b\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"d4a2b8e4478ae4e0\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"7ba29ad059f489d2\",\"/knowledge-medium/src/minimal-editor.js\":\"ce6cb38e95a0d2f3\",\"/knowledge-medium/src/paste/armedCut.js\":\"fb86b1de74d7e943\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"4b388927356d6087\",\"/knowledge-medium/src/paste/clipboard.js\":\"49300dfb48c99f96\",\"/knowledge-medium/src/paste/decision.js\":\"546a4dbc8ce04877\",\"/knowledge-medium/src/paste/operations.js\":\"f9005bc879a9062e\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"8cbd06c7761e110f\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"5b8e716a28458cdb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"2fa72b15d45a258b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"1cc09af6d9f9460f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"5a7f3fb79dc57282\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"fc15dcba66972446\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"8804a6b9b55af148\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"3c66f2cc76bc8eac\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"2f4ab95c1b847fb7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"5eea5e3e3a9c9f8a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"f0dddb354fd293c1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"7fffa6783cd516d2\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"c1e673c4fcabc233\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a7fb700ad38f6e40\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"325e509018ab8f71\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"088f42e0c11f2f53\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"8f09ee8279f4bc23\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"77cec00c27be4f9a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"425bfc19d0c6946a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"66286021ddc424b3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"e5f8a3fa81dbeb48\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"6b4c6966781998b5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"b3ca0d81f2bfc1c4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"4a8bd1e14941d836\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"14f1671dea8d7465\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"d0d84acd215976c5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d6aa6257b985e93a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b87210f9bceaf016\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"6306a918eb846c01\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"ba14fe5e73d87387\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"7705cd2639411e1f\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"49b70f87e7a77cd2\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"caa5129fbfc4cfdf\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"0b1ce092a39a6863\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"7ec9032a1015a5ab\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"7b048107aa9f38db\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"d8db721bb43effe9\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"e764362b34fe280a\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"5e8321e8e042725a\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"80c7dc76068b4da3\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"c7efabc613d6d63f\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"9841335a81950cf9\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"515e90f7902d00c8\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"bafe77925a7d789f\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"9ca3163ccd1cb121\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"ca3841bdc526c037\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"084519bf6d9f042e\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"4830df821816e1a7\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"15f16d0eb54d24a9\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"6ef01c40feb8e7ec\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"8ff132e218714e89\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"3fd268096cd7af44\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"ee704238af719ea5\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"4be4da69440c3c6c\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"c82f6ed67b34e0c7\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"18937c230f170186\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"4998185ac500d18b\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"7e3c284bcd673c7b\",\"/knowledge-medium/src/plugins/alias/index.js\":\"f20bfdf51945f98a\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"ebeafd76e4ba4010\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"d60927db056f454f\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"0bef568d3e6aa962\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"159506f41dbdbcf5\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"081107f499cd4bc8\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"0b09ee1e573e3281\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"914fdf64e5d621d9\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"6854d721be7b30b8\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"f70ffa9e4759ee34\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"8aced5be18a66c79\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"a9c32ee1b9eaeac9\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"72edb7884162b3a0\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"df72a2f593d8100a\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"39dd0f45022ed6bc\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"3dd34f9b787bd1eb\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ff396ef11b6fdbbb\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"32f95adce8487a8b\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"63a6c38ac8af2f22\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"bee04b55ae5cf470\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"e4eb147c86c826c2\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"f85acd37d3178361\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"da5c4e41973bc255\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"f60167e7c667d9e2\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"714d76956ee08b05\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"b403fd412926e65d\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"e442b87099b2cb82\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"7605fc67c564088b\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"1a387f1719b1a548\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"8c01b7bbc56d6e8e\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"93822bcd04ebec80\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"3c327c14f6df66d6\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"ecab325b44f92df0\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"5c5e79063e3ac90a\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"a78d3b755b085370\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"1e8f158c2f98d0c0\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"5d6b4328aff3613d\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"e1ca513055ee4b4a\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"74b1b5805888f3fe\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"2f0ba285e43d6a8f\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"d9717f4508236e98\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"444cf04eb7381d48\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"3ab84616c8c6db0f\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"9b4c511b489a21c0\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"c903cf8319d9b5c5\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"916e72baf03dddce\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"04f68f697c638334\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"c6ac86e0995d7b5d\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"d82f96e704339d0a\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"86dfddf322954235\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"ae9340e702ba4c9e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"fa2d12a53c9b8547\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"f0d22ad7fd725cc3\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"e5708aee1c81df81\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d4729db11046c3bc\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"8e50546a68dae12d\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"747cec2747cad61f\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"d30f9b5706f3b4b2\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"6ebee665dd7a5e48\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"c4fc09ea65b4077b\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"272293d4406622db\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"dc47798127a52668\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"5ae61fe419db4103\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"20c5d6b957dd9dc7\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"580a88e813b6a63a\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"4efb4581dbb9ae22\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"338314c75bbe742b\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"3f8e91a684edfbbf\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"29acba43ed8fe1b4\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"750b7bf4780899f1\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"f156162a8e836c6d\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"59f0801a661e8c05\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"077afbe53debced1\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"0d180183c55fad94\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"39ae42c713d679bb\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"827919722deb1c36\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"25fc6ca89af0abb9\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"6c01bb73731becc0\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"fa1f87982dd81ebf\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"3343e439b0506067\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"d85df6e75c427c87\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"476c959e72557ad2\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"89ded20f8704a12d\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"77145bac4b50f1ed\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"c6c52071077a034e\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"7b7f7a89729d56c8\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"8f7041395040fc51\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"e9430a3a227af629\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0a6b4fa9ff33f9a0\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"407e87c4e038e8a9\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"ff3ae5626b55272f\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"ec033ef6ea4ab6be\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"1bc0cccc7c764779\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"a6ab15236c0fc4f4\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"0e0d930c0486ab8a\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"5a06c04a667d2e5d\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"36f025fa71f06561\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b05c70ba7e28be4c\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"a75f6f10d4857ee6\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"5855f3c83f4efce7\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"fa093a59af7ffd20\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"589cd823a96e660d\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"e3fa4dc74fbbfe3d\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"0438635118b8cc9b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"a9f393c5bed9beff\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"ad9060bb852a60a6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"80174ac20fb523af\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"27cdd0b8ffdd1489\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"02d7000c8a33f0b0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"966d328abb995c8e\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"483e12dae9b0dbd9\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"99536f2e1d0bc180\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"a4d27720ab4718bb\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"39eab17107a390c4\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"5511b78a9163ac93\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"de4bc248ccb85b8d\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"22d43b16b79fd320\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"f0e205c13f3a2511\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"3b2b155976c7a24b\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"8ac4e249d216a366\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"1c2548c783099742\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"d0f3707090223021\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"26a3da25f467626d\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"f16c761523cce50d\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"84b62a15574ef801\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"1d462d4560636575\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"a1f5fcc924741608\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"f6fd19fe6df0156e\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"ec4c81aea00aa215\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"82f5a3e84ef0e6e2\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"277044dfc11c6e89\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"229a487ad91fd4b8\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"018b02305539e7e0\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"a66e8c9121682f8f\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"33952d13199fadd2\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"ea951357c38e16e4\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"7ea9b4d50c42d50e\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"25b70c41a8c5c853\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"88132d7587aec8db\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"cfb597e0b6f044d4\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"6c63ecc39885250f\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"5ca0975a925949e8\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"fe0ebfbd320f1466\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"8281716eb1360b09\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"8e57295faf51763f\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"92e4bf05ba8765df\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"01106369a057a3ca\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"ebf00a7c3173cc3e\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"7f1c16f9bce5acdd\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"a13fc1b09f627a09\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"795a7e6899158a5e\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"c5033d83b4f283bd\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"43aae1c9bf4a6453\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"471e588ff0c72952\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"584787ce2f3e542b\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"cf5934cae4970897\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"c6ab241a1183e32e\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"de611e5e74404f54\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"e3525b00d0142c38\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"b7f412d7fb49f1e9\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"98d2c40c073d5441\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"b9dd43f5d722404d\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"df415c6f905911ec\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"843cb488619054ed\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"8ead8f7b76137566\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"7405908b7877401f\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"48871eccc47eaf30\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"0f72818a731f9a85\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"574f6d6ae253eda0\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"e1b44f04d9e1a839\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"310f331b5f0c7b1a\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"bc882a79ce6e680a\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"23046ee650e20251\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"9f54170425b483c4\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"217ecb3fd9b626ba\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"41772376fb063769\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"959062470734c438\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"456536db54bf386a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"2c69ce254d85c4eb\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"2e938bdd79744cee\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"b862722d7d1625d6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"8b50a1b5191ea780\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"b8c6314177a8e906\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"6c391a302c1fdc32\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"11520a58a8230bc3\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"bc40144bbf566ed6\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"b81849df086a0d67\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"fbd9074a9f6fe5d7\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"df3df4930591f072\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"56c8e8369075ea80\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"8534764f3ab89e2d\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"8a3aee323e56f9ab\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"797f0c00cabec177\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"a8b424aae96aff6d\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"e3657e9c787d7144\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"71e39e50935aa22e\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"42566de51c72f8b1\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"35b0cde4255691c7\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"c86e6e6db64552cd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"a076e93a61a16b81\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"2d57e37072f6f4f3\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a52fbb9ca7323d36\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"eaee1be7c8d009c2\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"8adbc05dd3e4b86b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"4571f2ff3b274917\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"d7c072f4902a8e07\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"a58e48dfe03f7449\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"b155d7cf68aec362\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"10ed32b0c5bd0174\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"74f763bb18a026d0\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"03371f7643de292c\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"5b0e3ab471d758fd\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"df0d847e17c9fa1e\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"8eda192ed488ef4b\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"6c0328a986bf513d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"529912381b7d4250\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"30bf498f5d5a7fdb\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"da55ceb4b5b0ef35\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"b0a0acbb72664ceb\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"9715a87b8dacb1fb\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"e66d090453c3b3d1\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"7bcc92d4cb8dfac9\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"6f3191a9cd3697cf\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"79591ddf535450d8\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"cdf10974bafe6efb\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"4d17781dc8566b29\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"b353b1f27bf53d9b\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"3b1a60ec0a43fc67\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"7ea3ed49577f3635\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"43128f9bb1994190\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"08bd4c7d7596693a\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"35b5957888929b2f\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"82dde4880a86c876\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"23dc9d3e97345a38\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"cb4747a1aa13f810\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"454a3d9a9d1a7d10\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"282331ba15a07f43\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"66bd88f25703767f\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"859161a0db68b69d\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"00ba56db30ec6265\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"62a320c075808b75\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"9f3640df713ffbeb\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"9db1404c4e9088dd\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"94485b10041c9b01\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"857a0c02ad4d4bcf\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"50b3c3da646344ae\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"c482052c1e3141a6\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"1f1d79eb31f4b7f4\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"2ca5deed52147aaa\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"d4bfbe336c32cb76\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"835f9b3734af5d90\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"35ec45b3242e31d9\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"3c6f40a9c33787b1\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"a25b7b768cf17618\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"a0c1b2e25a5c06d2\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"06c20fa6be58a63e\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"643c851ddb7317aa\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"a387bab41ed1c55c\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"37107a77d3bf5df5\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"e892daee28d0d3c8\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"607ac46caa90df22\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"03ff671036dfbe9b\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"02351d66bf388a88\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"5b04e2e5eaaa30ac\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8a86a7e37a7c2fbd\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"7971d04115de4a78\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"4133e76a877f3757\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"8d014195ea7bcd07\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"0ffad450847c7677\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"77960bd1c0b6e7d9\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"2c061f5716dc6010\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"50ff198f4dd0dcfd\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"f6ac12ef5a255d09\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"d95f5ef2c79b3f11\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"da0d077133cff63e\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"bd51f8505b22e48e\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"1ce79d3ecb818c9f\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"6d4c0ed0ecb86019\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"7d236936dc352642\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"01b913f1cbeca6a3\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"9e1e8f778c5bd27b\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"40fb7fff15aebd48\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"ab2b12b6bb9f4294\",\"/knowledge-medium/src/plugins/geo/index.js\":\"d4c76e2ac51fd23c\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"aba721dae60039fb\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"1aa458bfab259919\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"5ac2120808193f9d\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"f76eb0c9e326d8c0\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"8512d2254a5fb37b\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"565fde7d7f1a8bec\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"29196dd11fd8c494\",\"/knowledge-medium/src/plugins/geo/query.js\":\"b4899bfd31483f17\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"54e83b9712b8555c\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"d217d1486ef9c78e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"c8138812dd52ce51\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"995d91f9fc733bf6\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"c28cecfe8e23c0cb\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"6197653ff308b9fc\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"4d60017aeb19b1cf\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"631c0fbd9b8fd28f\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"646792c896263cd6\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"03dd8ca9f54ddd8d\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"28d663aad77797c2\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"992a62da503c817a\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"8f782779e0b5282e\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"2686454a9db606ee\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"cae2c310872b5412\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"42ab0ec1cae69ea9\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"8c7a9b565a328fbf\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"f448fee009284ff7\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"688a79daeba4a681\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"d9a1bbd52bb76e7e\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"7820dd512a4bc0b8\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"ac1193ca337cd478\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"887f8045d1cdd22a\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"b36c47ea889fcfad\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"24cd5ab3caac73e1\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"3d452c6cdd71ecb2\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"b17268e6346c34af\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"94409076080e71ae\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"e8830bfe470de0c0\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"ca5368d211918b22\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"321368f78c70318a\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"b80662b45fd6a125\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"57e2eb47d98a6c98\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"4a3b84d34b369ad8\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"c505472eaa40331b\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"2f6e40b5abf6455b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4539cb86a7604831\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"624a7e6119de8b21\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"cb3c0f904804ccf6\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"a07a63a68e0fc392\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"eb98907ea973544d\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"3e0d2203c83387da\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"00bf28e9e8f020df\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"6d266a3e769046e2\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"433e22b722510f90\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"b9d688b65f4e6d94\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"5e0e17c3a8b8f205\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"6ae9396460ac5e18\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"1e4c5756d08203b8\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"e1ddd5a6d22b0c96\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"592b40378f3c77ed\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"b0071d4b77851004\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"2d487457916c7e00\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"eda613bae5f7698e\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"365900d86ae21f58\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"8ed354acb23fbe4e\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"0e86ea5ae5c2c0a1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"2691c24813057c4e\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"d349162b7e12a627\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"63fd8936e15be160\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"7e4c713b687afc10\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"bf67c7c4769b36a9\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ac43d88f84532dc5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b1c358db6c5aaa4f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"fc129cb00bf70b79\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"b1c4a4a7c61727fc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"f547331ac2d1abfd\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"053aee1ff8ba3c5a\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"1a3c4e75fd7e8720\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"62acc03f241cc11c\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"b33db6262e148196\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"acab04ad769924fd\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"23e40c9987c165ef\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"c3b75744a04ac1b4\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"73138fa1d98d415d\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"db5a313b8acf4885\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"681056eead0a5623\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"1698bf6094c9efc2\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"29babc02034173db\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"9edc5e0d09a3ffea\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"d65e4559e42b7614\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"380d1d882e841cb4\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"4727b1e4021d2794\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"af308e04b39cabc3\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"bb6080e7eec7e292\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"98cca1ce14d5c570\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"a4012025d7092a71\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"4123201975689f0e\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"3c7d57d3fa1062f3\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"479a0ee73fbe791c\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"3bac2f0ef22d1a09\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"7671c320bb786dc8\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"3e7b4522e6d3f7f0\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"bb15d450cff1d21a\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"169ea52460e41622\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"86559bfb6a19bd5a\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"dfb18a4ca58423d8\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"679e28d29d4f5c15\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"0750e3bcb2580598\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"0500f1504618ace5\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"fea19b8fff2ddcb5\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"36d92753ca03fa6e\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"b3cb0ccba3e79f54\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"72ed2205869c1a0d\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"b295b243eec53940\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"2a5d63ec8f384f92\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"b60ee6a8045d22d1\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"7f0024bbe16a9f75\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"ba134ef80c070996\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"1e8e3535d5c2ca4f\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"4fd70740502a8ca4\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"dc8ac05e061b94b4\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"830453775fea5b8b\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"7d6142611baab8c6\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"481e0857c713f884\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f710a8beaa3d8efa\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"42fcb76922529f72\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"ef47d81c8036bd85\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"23afc6b08d1c2bce\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"75861cb719329960\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"386f0985c7c679be\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"67ed101920618201\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"e03b895830caea29\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"35b5fe425670711c\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"a436156ebed919a6\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"9ef48a731af6d64d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"6b485d666c6e66d6\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"c036942b6aaed6f6\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"06ad8d4914f7e4f7\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"381613f8b5ff6a88\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"e476367f98ba3ef7\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"323d4e80349cf149\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"9358521fe81b9dec\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"f08740bba57638e1\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"57e8102529e0c630\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"3a51d9de58d3e846\",\"/knowledge-medium/src/plugins/recents/index.js\":\"b605b891e0fa8afb\",\"/knowledge-medium/src/plugins/recents/target.js\":\"620865839cab8605\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"46c2ffa42c18a5c8\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"359ab255f1d5c9e1\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"3a82eea20736dcea\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"5c264c4a8ea309f6\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"c1a0ec4671fcff71\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"8b4e250c2a31b773\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"c08e875b0da0c04c\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"595295ea58351e75\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"7aab9d6c15c5acfa\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"7670a32460723ecc\",\"/knowledge-medium/src/plugins/references/index.js\":\"87fd5030c8f09311\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"92a5a3b1e7f174a3\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"ebbc37e26572a781\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"e894bdd335a9522e\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"dff35aa7573a50c5\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"6cf1cb83adffd2f0\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"cc2bf74af875082e\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"9c39c49ffacf0a95\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"dfd166b65a8d27d9\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"fc5e8bc6d6177437\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"c61763c98cd0e269\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"3e81532ecbf31f6e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"ebe40bf8505101df\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"c111e138acd8b52b\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"e25be2f3304f5394\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"04caeff31a6d3c38\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"220edc3aa8220e0d\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"ef0ae16caba52cdd\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"37ce010490bbad92\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"7cf9a91b957cec92\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"29f523ce7d0388bc\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"b273d0189c46eceb\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"7328800d30af9dd5\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"55b7d5a7d3690837\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"316d52ded452f59c\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"39a65e8cce1ae010\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"e1be0e51d46897e7\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"c894e7156d711f67\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"c893e86c7eab1258\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"f05907dcb3107da2\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"c35c7079752d8664\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"fd4ca9a908af7ccf\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"b88d7cb33b19cafb\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"a443cdb8e4bf67b1\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"113f7834c968a4d9\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"48fb621d7b1aeb5d\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"3c6641fc6cbeac8a\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"93512586a6cd29d6\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"247f37489182d562\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"f31cea6551dd79dd\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"529dbf098192dde7\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"181d7a045cc9f81e\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"39c192d2064b13e1\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"ee0c72ddd5583abf\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"d0a557a690d58a41\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"1092bff47df810a3\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"910b6eb356b529e5\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"a6b6f7af71fb9363\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"739ed3eb9cbcfc97\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"c7bc36d42b4a0144\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"a0c71252dfdf0215\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"c5775b19abbbca14\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d0162dc83932db62\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"43ee17c957975986\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"397d36b214a249b5\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"59da8a704deed671\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"2b07d0a24d101aff\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"bd8b73c9774ac48e\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"98a912e0e0ddfe93\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"cb9009ae4e9013f3\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4b6786316e0580fd\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"e4c5547e9d7acf78\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"4dd08bc1dd5678fa\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"f1558271b957797e\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"fdf450e65fac50c0\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"34086ff9f1bf150a\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"23b69f6311e4ba21\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"3de5c796eb2698b6\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"d0b1c5ac8aea9ea4\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"c34f89f90c8ae4c9\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"0cda4c42f16110f9\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"c72251e7afb04283\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"e54ade9afe74504c\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"1699ca6d9849aa99\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"a195adec9fd074c1\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"b9d2db82819a9cf2\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"c7ce94559dee5e3c\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"e468cb5d00ca7658\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"1df447dac15c0fcf\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"688bf2f8cd81c200\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"9ac0132c0798f9d9\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"9cbf01c95231a5c9\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"fe46732776d33415\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"291cd106ba688b4b\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"891c6e0b19941d66\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"b6185a30c21d6f33\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"68b2907fe360ecaf\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"b5f016c28e052dc5\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"358dacbb9b6e1694\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"e9c54886ee9d8abf\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"f98d3e2d1b6824b3\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"1e7440c05a07f31a\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"4dfc837d9190393e\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"6ac5b22157772540\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"d54a353c040a3bcd\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"828ff2ef8cd999cc\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"fe247f2b5c117997\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a389028356add0c7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"7cefcc9181b1244d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"6d8cb21a46017efc\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"69ccbc36b18b1a1c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"308d35ae4dbbad96\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"f0d9c5eaea4778b6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"fbc4e59174d75cf4\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"bcf2305155f9757d\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"9afaccd920be65c1\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"a434ffc6e9165d7d\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"11b3d75bd9563fd8\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"f672363f195cce00\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"4a01425440146046\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"3be64302dc88ee32\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"b33d3c9be0a89ec0\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"e08286c80e32cc68\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"b4759d59c530da4e\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"d9ef13eef1546ccf\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"b54849773e786cbf\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"46f499dd075143b8\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"3747efdb0feb44fd\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"cce7dfa8efdaee20\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"6dd6ccba259ac271\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"9f42123850d34afa\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"f498ab485642202b\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"5bcca68e09ba6c24\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"4688db1d9f8b2702\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"5e4a61b78222bd5d\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e73047d1a09b826b\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"5e5fad337ee07010\",\"/knowledge-medium/src/plugins/tables/model.js\":\"c4514ddccab42809\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"38a1ee7b1cbcddf5\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"ff30c3dac6d5391e\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"e7f5e6bbaf7ad469\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"99d354715e038a21\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"84848814169d2130\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"e3fe342eff50a489\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"b69381c940eaef33\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"fe9076d1cfebe61d\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"d54e30c3512891a2\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"9436046c2e124f97\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"072416d9f8154026\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"7270c19fed4ba5ee\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"cf6d5c6576fe6314\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"9de7f1a191077a5c\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"483d63a9bf22af82\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"019f22264f7b2641\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"49956d9a97810798\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"3aad686e3cb265b3\",\"/knowledge-medium/src/plugins/todo/index.js\":\"06c0a44211f008b9\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"c714931f324119f6\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"6591fdf719f46e84\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"bb49a7ddbbd6479d\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"eac5f257228c0f30\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"14e3daedfdc5208c\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"f1fa2c74da4f43cc\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"6beaa1666e638d80\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"d2dcd0bd2dd358fd\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"da5af7ab9d1bed9c\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"947b0b2116bdb9e9\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"c3211e3494031ce0\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"ec8b006ee534863c\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"73169167dca64add\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"6dc1b7ae85ca3a87\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"03f09f8b40de8998\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"73c58d93380e7945\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"e04e8187e210b448\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"844952c22369c44e\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"6ae9324d0713f21f\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"0ebd53ba72fa7419\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"cb4e57635f5d0c19\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"d10724f0b330a0ee\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"bb2b281ba8f83142\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"560aae7eb7a09144\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"fa77071b3ea529c1\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"48ca9faea439f1b0\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"3581d9f89d6bfce7\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"3536d707f493d6ee\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"d481653d95df6c30\",\"/knowledge-medium/src/registerServiceWorker.js\":\"863edd964142c858\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"2492be125fbc29be\",\"/knowledge-medium/src/services/accountSession.js\":\"cfaabec538d6c65d\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"6f02de8b856c18f9\",\"/knowledge-medium/src/services/authStorage.js\":\"588861b1cd5dd64d\",\"/knowledge-medium/src/services/powersync.js\":\"59d0ef33d3878a8e\",\"/knowledge-medium/src/services/supabase.js\":\"118fcb30c85d411d\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"55d9e022aa1aaf38\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"b016967b3a9657f5\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"26c87025b6372fb7\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"826f0bc0166e0d7a\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"461765a284a63f7a\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"b0c7ee3d1644fd21\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"958f2818cbf7b096\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"e557dee4c1e6f63f\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"a2e999f970272821\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"fefde005137f2670\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"42f4bb00f304ee6b\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"6175b236a83d3fdc\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"734d8dc39be044bb\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"08d3ccd3cd70d804\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"ac8cd845de2fe92e\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"96c2c0c1b157cb6b\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"abcc8a5e40445123\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"884e92ce86f94521\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"ac24c73640b57951\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"774e7a58aa83dd81\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"fc50959ae00dd91f\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"76973bdec0f7279d\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b077e0f6490b2e1e\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"3445733d90496ba8\",\"/knowledge-medium/src/shortcuts/types.js\":\"66e9ad9a62c1a1ba\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"02f0a57b41781018\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"41b6d207b2693ca7\",\"/knowledge-medium/src/shortcuts/utils.js\":\"d8db54dac6afa52d\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"366019fac92ce79c\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"ea70051dfadb2298\",\"/knowledge-medium/src/sync/byteTransform.js\":\"c43b13175916a64c\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"4b50392d40b20d01\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"6bf66d2b59d4cc48\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"a54e06c5f5b0f3b1\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"0094c55970260aa9\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"55827c6b4275726c\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"a7ba33204be4f0e2\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"da2a49235bde5660\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"0b58af7e42997f63\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"a408a871739945c9\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"8803ceca9098dc40\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"f148165ffcc73630\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"3585286cfb4a437d\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"2780112e99064690\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b4684bc18f015fe8\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"45634ba8918a403d\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"b86b66fcfd376ce0\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"757e6184a4b0813c\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"7922d151a6b9c562\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"139d64d83fed80e5\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"bafac31e66301155\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"0572526b5b5aa4aa\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"25fce0c0e6e5f607\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"64745e592da326ab\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"adb425529b582259\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"c6ed907d90454a9b\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"be9ec1422231035f\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"a8f64cab6af5f6bc\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"9afb46c19332911f\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"33e72c6b1a0a68d5\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"8e2e6270fc544624\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"db9e7445fe099bc6\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"797b8cbe3a4f4c90\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"939ccb22bb9fd704\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"c02735b3ded8e25b\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"cfbc4a833cef3b56\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"ab2b9a5291d9b862\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"964f5480376bf9e7\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"5393c7eb5ac9f3be\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"6461d42e14224a60\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"902770abc1da2ce3\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"7f706d217003cf6e\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"21568342cb40a976\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"54b6ca24e654c7de\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"dfdf8c568ab15130\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"02c96a75341aa89b\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"07c312f278459d22\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"d0f20fce8eecd6a7\",\"/knowledge-medium/src/sync/transform.js\":\"6aae6a12829ecc11\",\"/knowledge-medium/src/themeBootDefaults.js\":\"86c9c82d58fbe9e8\",\"/knowledge-medium/src/types.js\":\"7f79d011cfcb44eb\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"cfba0e252e0604c1\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"f306f803c6f57c62\",\"/knowledge-medium/src/utils/array.js\":\"d53d0b0f1ca9072f\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"e952f710d53b0f0b\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"b9a6f997153333cf\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"d8d66f8520f6077e\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"0c9c5e09aafe5b9e\",\"/knowledge-medium/src/utils/callbackSet.js\":\"0f8e8a28311c56e2\",\"/knowledge-medium/src/utils/clientId.js\":\"f6162660b1925a6c\",\"/knowledge-medium/src/utils/codemirror.js\":\"dea298f7478bfd40\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"52af91c081b6e825\",\"/knowledge-medium/src/utils/copy.js\":\"65cc0c0fe7a7477d\",\"/knowledge-medium/src/utils/crc32.js\":\"5a8cb625331ca765\",\"/knowledge-medium/src/utils/dailyPage.js\":\"22c7952393aa7201\",\"/knowledge-medium/src/utils/dbForensics.js\":\"a9e775213cd74293\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"996b7f6bbb7afc76\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"cd87fee06be683ee\",\"/knowledge-medium/src/utils/dialogs.js\":\"ea83b9dd53b6880e\",\"/knowledge-medium/src/utils/dom.js\":\"cb2f8e1fe1c57b06\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"45424fda68b48e9b\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"fd634d3ce431a4bf\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"e2c628e0501ff6d9\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"a487d92eeba1203f\",\"/knowledge-medium/src/utils/flipSlide.js\":\"804c35e6f3f247fe\",\"/knowledge-medium/src/utils/fnv1a.js\":\"b902dca7f46b3ef5\",\"/knowledge-medium/src/utils/formatBytes.js\":\"8a00a3e251dd58cf\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"36e28e0bcdf6878d\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"46ffd19382574c1c\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"510ec7c11772865a\",\"/knowledge-medium/src/utils/importFile.js\":\"d7f8a9f307534b1b\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"92a9f471fd48ade1\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"09fead57e775b210\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"6efe0a0c4841bb2b\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"1f44568bb7ebe0e5\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"6c6bcaa9d79fe8fb\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"613d3640d21a4659\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"b732b9f0fb2145e8\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"213d73a51b07376c\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"3306c7d67c310f5c\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"2271b2112b8ed666\",\"/knowledge-medium/src/utils/markdownParser.js\":\"124c44b0ca42d940\",\"/knowledge-medium/src/utils/memoize.js\":\"2ef23209c00b18a7\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"01dd82554ee2f053\",\"/knowledge-medium/src/utils/nameList.js\":\"b872807f77554874\",\"/knowledge-medium/src/utils/navigation.js\":\"7c62b4e70a9fca25\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"09f5459db244029e\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"a6b21270adff1526\",\"/knowledge-medium/src/utils/panelClearance.js\":\"ff635abf2e26e4bb\",\"/knowledge-medium/src/utils/panelHistory.js\":\"1df52eaa184ff37f\",\"/knowledge-medium/src/utils/panelLanes.js\":\"d6948fa997b2bbb8\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"c6dfe4d46725ab24\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f4acfb3e9b7d1fee\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"5e52d9584fe5b318\",\"/knowledge-medium/src/utils/platform.js\":\"d4a98fb25e15d429\",\"/knowledge-medium/src/utils/pluralize.js\":\"cb7e9be4d5d0e125\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"847f11d93f27436c\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"660197221b58e6be\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"b7c654b59a1caea1\",\"/knowledge-medium/src/utils/react.js\":\"49772c520441792f\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"89a190af815bb448\",\"/knowledge-medium/src/utils/relativeDate.js\":\"15cbca293499fd40\",\"/knowledge-medium/src/utils/relativeTime.js\":\"11bd10c69f54aac6\",\"/knowledge-medium/src/utils/renderScope.js\":\"d53580c75d10cb7b\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"c052f4dbce1804e1\",\"/knowledge-medium/src/utils/routing.js\":\"75d8a71b10224934\",\"/knowledge-medium/src/utils/safeMode.js\":\"33def4a4f25fdcba\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"65c1097d3e523445\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"382f168a8420a8fc\",\"/knowledge-medium/src/utils/selection.js\":\"9e2e28ef8764500c\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"4ba2c7a717963bb2\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"185d49f797276576\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"d16c04b1c78c3706\",\"/knowledge-medium/src/utils/state.js\":\"34ca09bb6bb10c1b\",\"/knowledge-medium/src/utils/string.js\":\"4251e066f79cde78\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"850e12d4cecaf882\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"79c079d4b911ab9b\",\"/knowledge-medium/src/utils/toast.js\":\"3d1460f92e85bf83\",\"/knowledge-medium/src/utils/toggleStore.js\":\"67746eb593c65688\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"b8f36a95581a363f\",\"/knowledge-medium/src/utils/userActivity.js\":\"22413989c02abb60\",\"/knowledge-medium/src/utils/viewTransition.js\":\"7f8b664941d6fa9e\",\"/knowledge-medium/src/utils/viewport.js\":\"2d195c2d62c4115d\",\"/knowledge-medium/src/utils/webLock.js\":\"20566cd89e162298\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"1955c56efe300155\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"2cb46ff4284fee8e\",\"/knowledge-medium/src/utils/zipArchive.js\":\"0812430cf9baae4c\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"6190fe13800683c1\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"8e6d9112ec7b1536\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"60eb0f47460b526a\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"f1fe2aa614a00356\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"db0ad3c7d34641da\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"e018a0c43fe3df62\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"ab97558c3664fd7f\",\"/knowledge-medium/src/vendor/react-dom.js\":\"87db53c3f3f45974\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"75b82e9a9621ab11\",\"/knowledge-medium/src/vendor/react.js\":\"f79afae5be791d2e\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

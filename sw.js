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
		buildId: "d2029f65b287-f19313a4",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"6fa514e66d902064\",\"/knowledge-medium/index.html\":\"6fa514e66d902064\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"aeabc631a7b3a392\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-BDSM1GWj.js\":\"ac5ab9c79ebc4820\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"88e5d6dbb1cb0e51\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CJpuda0R.js\":\"b5650ee9406c13cf\",\"/knowledge-medium/chunks/FacadeVFS-Dt8_gGjd.js\":\"1920f645b5bba623\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-JQgwyi91.js\":\"4454b4c030c1646c\",\"/knowledge-medium/chunks/MemoryVFS-DIvElKeR.js\":\"864d8d9b3a4e05a0\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Bh191Jgl.js\":\"032a05767fc2c6e8\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BmTkFSm6.js\":\"512227c04b175580\",\"/knowledge-medium/chunks/Preview-Fq1e4OBQ.js\":\"59f6003fe2b70c9a\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BQtmc1ga.js\":\"ba837e01e6f0a30d\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-wbSqq_wE.js\":\"a22aca6c22c0e353\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-Dh-YLCoX.js\":\"472c097fb1b662ec\",\"/knowledge-medium/chunks/freezeExtensionImports-CrHwcDt3.js\":\"7f46c659dbd5a7d2\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BYPQKjOo.js\":\"1c3b92002256bba5\",\"/knowledge-medium/chunks/react-BjyAP5NM.js\":\"30e2683a3b60859a\",\"/knowledge-medium/chunks/react-BnQ3sPf9.js\":\"5502f3223569202f\",\"/knowledge-medium/chunks/react-BsGimG93.js\":\"9ce17ca4f0adae67\",\"/knowledge-medium/chunks/react-ByptVQ4Z.js\":\"3955876ef513ba69\",\"/knowledge-medium/chunks/react-Dx4pLKn2.js\":\"f8ba4d07a8e2f865\",\"/knowledge-medium/chunks/react-Syq1C2IK.js\":\"cddefd3cb24cddd6\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-AoBa-zkS.js\":\"d7508691c41b72fd\",\"/knowledge-medium/chunks/react-dom-server.browser.production-B6AZd8ZZ.js\":\"daf41b057302c7c3\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DDjA5eCS.js\":\"97b0b98d208b8392\",\"/knowledge-medium/chunks/react-uyRi0UoO.js\":\"e7b5ed03d1d61fd0\",\"/knowledge-medium/chunks/server.browser-Ci6k5HL-.js\":\"d8be2be2713a811c\",\"/knowledge-medium/chunks/textarea-B6aZMuTw.js\":\"40f1d383a3f9e80b\",\"/knowledge-medium/chunks/ui-R7pq2dVT.js\":\"df17333ed6e11d9c\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"a9f036b32367ec33\",\"/knowledge-medium/src/appUpdate.js\":\"fd5b02c6087a8321\",\"/knowledge-medium/src/appVersion.js\":\"62f82afce4673e59\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"cedcc4884f579f5e\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"c910b65d0e94a95b\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"dc55ea161cac3eb2\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"5abab0293bc02a44\",\"/knowledge-medium/src/components/BlockComponent.js\":\"df731a40a713fe34\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"f26aef17b9683907\",\"/knowledge-medium/src/components/BlockEditor.js\":\"af18ea0ae5b6f290\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"35982a6b3350bc28\",\"/knowledge-medium/src/components/BlockProperties.js\":\"965ca510587fe96a\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"bd14be232441c5df\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"3103fac861cdfcc7\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"2b1169458154bb64\",\"/knowledge-medium/src/components/DividerHandle.js\":\"2b734e0ddb951ba5\",\"/knowledge-medium/src/components/DraftEditor.js\":\"3184abc87ce08526\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"850c449eda95d66c\",\"/knowledge-medium/src/components/GutterPill.js\":\"357fd4c6cb817709\",\"/knowledge-medium/src/components/Header.js\":\"82bedc29e937c84f\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"6fc92927f90b1d60\",\"/knowledge-medium/src/components/Login.js\":\"96a0fb6212ed313b\",\"/knowledge-medium/src/components/SourceReview.js\":\"a8186ae40baad617\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"d0e3e3f226046f27\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"0e5557bc66da6065\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"4913b97e689acdf4\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d7124fa93ab39ff7\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"629cc55ab6ddd67c\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"d53d5046988d917d\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"d9b8f335572cb317\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"aeeba48d9e3546c0\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"5a080a21f8d22da0\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"586783fb394ad7cb\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"348a632e128513f8\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"2d570d61ad4bc546\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"bc0603896f3bae53\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"88f8df412898b884\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"1a5c8a30e09c13b2\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"a999ac09de4b4b26\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"b76f822a3a577a09\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"6fd30173902d21bb\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"8c3a21ba925891f6\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"98569a3fade1c113\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"fded39bebb679dc8\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"481a604a68f333b1\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"9a07fd9c592c9252\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"c89c60898e453d47\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"16d0e37c9d197058\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"d24ee27f026491e6\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"5138ee970898de3c\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"4280b371b5570921\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"9451a2b4930efa45\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"08a118184d33196c\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"43da8289fb7c3272\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"98172bf9a63b3c5a\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"0ccb198d4d6ce219\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"1a21b446d6b20559\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"80b5d157615e9b29\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"45aad3837cfca348\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"f80792bfd8d5d7f6\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"2a27b1864f3614fb\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"ebfcd5407e423cda\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"42b03bb7a6e9d52d\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"edfbb54a195ccb18\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"1d7cf39a44766bf5\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"50c426d979465e29\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"34f899bfced05150\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"ec3a0c53fe2fc90c\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"4f9bb183553ec73b\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"527aa252e0048a2d\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"57439a0238488c24\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"e2ca6388c10c9f3a\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"7623cbc266991ba2\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"c744820034e4f7de\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"041027e93b2141f7\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"17df91e3d48c790c\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"3bdcd55a5200e268\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"5f672ccde736415b\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"d954d08c3602cab9\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"817f4c88ca41ecd8\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"2e726ec49f476216\",\"/knowledge-medium/src/components/ui/button.js\":\"5a6755a64cd6ce74\",\"/knowledge-medium/src/components/ui/card.js\":\"d860abfbd27d937c\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"05c533e38aadf9ea\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"be9b8b55390dd3fb\",\"/knowledge-medium/src/components/ui/command.js\":\"0ae5ff92a0a238bf\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"afae4a5a439bb496\",\"/knowledge-medium/src/components/ui/dialog.js\":\"0b22b556a59aaccb\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"a24f92d31415bd78\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"92ca771e46c3d3d3\",\"/knowledge-medium/src/components/ui/index.js\":\"c80b7ddffbbd64a4\",\"/knowledge-medium/src/components/ui/input.js\":\"21baef6dd080aa14\",\"/knowledge-medium/src/components/ui/kbd.js\":\"3e520b70a299f43f\",\"/knowledge-medium/src/components/ui/label.js\":\"ce753a9f46cfaa08\",\"/knowledge-medium/src/components/ui/textarea.js\":\"6b3f8b991bbf5941\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"83b4f54ef2c3c19a\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"227fedba6e933129\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"14c5522348d10cae\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"88d610b4fa2c9df0\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"8eb5e89fc6fe8814\",\"/knowledge-medium/src/components/util/error.js\":\"fc3535e655f6ff6d\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"b4e38f2fe8b9a92a\",\"/knowledge-medium/src/components/util/suspense.js\":\"3b4eaef64f65cde1\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"bccf508b5fc8b41f\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"3b600ed6433386bf\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"7f8d90ac3a13e6ab\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"494122e5ab0ef850\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"d3158e969c29819c\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"af35bdff1a5b3bbc\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"3d790a111f8ad12e\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"da0377671dfdc4cb\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"014090daeac5d2ba\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"a753e9cabe3101c2\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"512ebce3c6c6de80\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"298d6c7fdebba498\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"e77ec3ea6ab77bc5\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"435da2db2d3fa829\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"b1c36ef00fa56ba0\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"b30c6275a800bee2\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"c16bfff3ab6465ec\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"257bc9209a1a1fb8\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"e64d729712348e85\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"cb1409794477e9d4\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"066d7a61f02282cd\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"a8593bbbf76023e1\",\"/knowledge-medium/src/context/block.js\":\"ac08b461b9947795\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"1d516568f487f5fa\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"a3453a8bbad827a6\",\"/knowledge-medium/src/context/repo.js\":\"b8e9ae356ae9e2af\",\"/knowledge-medium/src/data/aliasClaim.js\":\"ac708907adb0f698\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"b92c1e9d896eddc1\",\"/knowledge-medium/src/data/api/blockData.js\":\"acd7d1e747a2bde5\",\"/knowledge-medium/src/data/api/blockType.js\":\"b5dc695b4dc4c9c7\",\"/knowledge-medium/src/data/api/changeScope.js\":\"d885813dec851891\",\"/knowledge-medium/src/data/api/codecs.js\":\"45c98e968ea54097\",\"/knowledge-medium/src/data/api/derivedData.js\":\"1707e3694d5666f5\",\"/knowledge-medium/src/data/api/errors.js\":\"cbd24acb5b5a3632\",\"/knowledge-medium/src/data/api/events.js\":\"bed9bfd08e5b4e12\",\"/knowledge-medium/src/data/api/handle.js\":\"1eb7fcdaca63fbce\",\"/knowledge-medium/src/data/api/index.js\":\"c9da7525ee1dc091\",\"/knowledge-medium/src/data/api/mutator.js\":\"1597dd62411a8793\",\"/knowledge-medium/src/data/api/processor.js\":\"ffa1ead183628537\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"6d05aa808c835772\",\"/knowledge-medium/src/data/api/query.js\":\"cabf8ff87d122e37\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"f5e9177757e3d1c2\",\"/knowledge-medium/src/data/api/schema.js\":\"1eb7fcdaca63fbce\",\"/knowledge-medium/src/data/api/tx.js\":\"1eb7fcdaca63fbce\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"d0eed7019f20f764\",\"/knowledge-medium/src/data/api/user.js\":\"0799e6a416ec3043\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"b7046a470cac81af\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"77e82fdc6a53e131\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"47fe19d2a2911499\",\"/knowledge-medium/src/data/block.js\":\"82a406e5b47fa9fd\",\"/knowledge-medium/src/data/blockCache.js\":\"6fbcb05b7afeb024\",\"/knowledge-medium/src/data/blockId.js\":\"34ec486f934b7bda\",\"/knowledge-medium/src/data/blockLiveness.js\":\"656d104bab3cffd6\",\"/knowledge-medium/src/data/blockMerge.js\":\"e4e17a55c1be2b6f\",\"/knowledge-medium/src/data/blockSchema.js\":\"eba30651e39a85e7\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0b18e1366d506b9f\",\"/knowledge-medium/src/data/blockTypes.js\":\"0f22678083bb1145\",\"/knowledge-medium/src/data/childrenView.js\":\"a3aa6627cdebce3c\",\"/knowledge-medium/src/data/clientContext.js\":\"d765fe8eef87eb9f\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"d218eeb894f50a9d\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"65755904683a340d\",\"/knowledge-medium/src/data/derivedIds.js\":\"3576f31dcbdc00a4\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"caa2829bbe55d742\",\"/knowledge-medium/src/data/facetBridge.js\":\"a8fda4c400392bb2\",\"/knowledge-medium/src/data/facets.js\":\"c4b7d49df57cda42\",\"/knowledge-medium/src/data/globalState.js\":\"bedbba76f62fe3ee\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"e02a670d34efcaa1\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"ca66dd7bf76a3d60\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"561bde251647864b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"3445c33b474d8098\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"575963f4f3227e76\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"169ec10ecdeec9fd\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"663f33274f8df66a\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"f068a1125df5f317\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"f6ebf31edd85b1a6\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"c7b3a7a6e8e81d2b\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"019f234ff750a2f6\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"e65e2075f29e7e60\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"ebd50837a5b47455\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"b258dd1ac7665ccd\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"75134e4a22cf8b50\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"3ce3a17bf17c77c7\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"4a6050d261dbd994\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"6c0b1527e41f0ae6\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"5c7c651e424d66ad\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"29b9c824cc6a9801\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"bbea5c707bb872d5\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"1f4249065c55a258\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"2a75c7438e2a6d39\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"60050fe1677ebcfa\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"b675f03dbc53211d\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"2e2ea078c49954d4\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"493e7ae713c99234\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"6b81b2a2f560313c\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"7e83dd7c882073c6\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"2ec69bca86a90da3\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"041482e76a9eb94f\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"e7c760619c9a0c71\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"4af30e3eeb3509fc\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"73582b0d7c17f1f5\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"fa911e6ea75ed0e6\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"90035e08912c8bd8\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"3d946b65fe0bcf6c\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"62847fdf13c7e80b\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"462a9b5341c17d9c\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e82e6ccfd2965d36\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"051a94cfcec3855b\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"3cb0a94a9fb2bd89\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"cda483f2c555edf9\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"72f6f23c396d6f1a\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"1ae6b854f47513ee\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"7797fb13072098a7\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"cd64feb2e29564ec\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"1e370fa93c9fb872\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"d9df6f3a7b6b7cec\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"047ba996b5714452\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"eaf5320cb456f043\",\"/knowledge-medium/src/data/invalidation.js\":\"87ad8494573bcb6d\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"2fa8790d0d51f925\",\"/knowledge-medium/src/data/kernelPage.js\":\"355282028180a615\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"7a96139684a618e8\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"917fd56fb95352e4\",\"/knowledge-medium/src/data/localDbStorage.js\":\"62c9a4ae8442e2f3\",\"/knowledge-medium/src/data/localDbVfs.js\":\"2cca1ca0bd30573a\",\"/knowledge-medium/src/data/localSchema.js\":\"5fa86a07efad58ad\",\"/knowledge-medium/src/data/maintenance.js\":\"71291148784ffa04\",\"/knowledge-medium/src/data/mergeProperties.js\":\"97968f5045f9932c\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"0df51f48d579d9eb\",\"/knowledge-medium/src/data/migrationsPage.js\":\"7b1d26aacb897560\",\"/knowledge-medium/src/data/mutators.js\":\"46cdf31293215dad\",\"/knowledge-medium/src/data/orderKey.js\":\"a0e57309b64d7940\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"88a6a27f376941ca\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d696c2276406321e\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"4b0e82430bb99730\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"ee8c4d53a1211b99\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"c7051c6ced7cb2c1\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"dc97f68d118d875d\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"9b330be97ebb91af\",\"/knowledge-medium/src/data/properties.js\":\"5252e6786aab8786\",\"/knowledge-medium/src/data/propertiesPage.js\":\"c2e4e00aa8185863\",\"/knowledge-medium/src/data/propertyChildren.js\":\"93c01fdde9f79260\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"a75c82b17acf2abe\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"7c1bdf3146771225\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"1ff95835046953ad\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"9a84fee68bf8f583\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"14eaa874b64e3f4b\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"a8653b5ecf118c93\",\"/knowledge-medium/src/data/propertySeeds.js\":\"52be9f36ba8c2fac\",\"/knowledge-medium/src/data/recentsPage.js\":\"2b6c766aa6ab2d68\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"afb5b9fc05154ea5\",\"/knowledge-medium/src/data/referenceBlock.js\":\"f2e31fc5d3a905aa\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"e121836242677eda\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"e6ccd4b161c308f6\",\"/knowledge-medium/src/data/repo.js\":\"7b38e9bfe5865561\",\"/knowledge-medium/src/data/repoProvider.js\":\"6be1258a6ec07c2e\",\"/knowledge-medium/src/data/rowProperty.js\":\"6267d788935eaeee\",\"/knowledge-medium/src/data/searchFilter.js\":\"046cee78551b56f5\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"c195438661617ae5\",\"/knowledge-medium/src/data/stateBlocks.js\":\"b4ae4771cfe57eef\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"01561164c3a937a7\",\"/knowledge-medium/src/data/structuralInsert.js\":\"764a45b9c99c084e\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"6a8c52484daafb19\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"7fafdbfea66f5877\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"8aa7095b89263931\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"c992d6c3c14d3d4f\",\"/knowledge-medium/src/data/targets.js\":\"96689c134110f4fb\",\"/knowledge-medium/src/data/typeColors.js\":\"440ba006aac5832d\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e6de22ba75b30efb\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"529d9f5a780b19bf\",\"/knowledge-medium/src/data/typeExtraction.js\":\"8150e7911413c7cc\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"ee8aff69cd6e6c64\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"b4bc59cfad2b56d4\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b89b2829e63b362f\",\"/knowledge-medium/src/data/typeTagger.js\":\"65666331cd3ae5d8\",\"/knowledge-medium/src/data/typedRecords.js\":\"0033e9d6f46f4ae9\",\"/knowledge-medium/src/data/typesPage.js\":\"0b30c593f43916df\",\"/knowledge-medium/src/data/userPrefs.js\":\"98fd0667e1b078a7\",\"/knowledge-medium/src/data/userSchemasService.js\":\"985fe347dfc7f93d\",\"/knowledge-medium/src/data/userTypesService.js\":\"998b953a7017ee62\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"ad799188f0095e59\",\"/knowledge-medium/src/data/visibleChildren.js\":\"0e85bab5385869bc\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"91dbef9439057d09\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"493bbab1bb093fd5\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"a7dde62df2fc0b23\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"9d62caf1900290ff\",\"/knowledge-medium/src/data/workspaces.js\":\"e9099d1e2cd079c3\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"b026c9f0c207040a\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"389f8b0f44f0b8e8\",\"/knowledge-medium/src/editor/atTrigger.js\":\"0cdca67d5c852ea6\",\"/knowledge-medium/src/editor/autocomplete.js\":\"7cad2ff4be5e5c4f\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"9edf15496362cda8\",\"/knowledge-medium/src/editor/contentFlush.js\":\"51e8051d6d50c651\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"d91f6d1a359c7275\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"2c323421342206cf\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"a0dae55d79c2b973\",\"/knowledge-medium/src/editor/insertImage.js\":\"3f8ff57f55ab9651\",\"/knowledge-medium/src/editor/openReference.js\":\"10dcc38b4defe726\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"d1894069b4cfd15c\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"87630d16d8f34976\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"2af1db48ee040d24\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"3cec3781a8a4899d\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"2d0e8465ae94471f\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"25fa2f1c5f2c511a\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"2c88a20ab45ce85c\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"149b45c0e06bef7d\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"c9edb1d5623d5e1e\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"0f6d8d69f4eb80a1\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"f1d6f7f0d812760e\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"6493a32faa561142\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"dc087e76cd0ea683\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"0fa78daac1a650b0\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"acfc01dfb9261b5d\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"a47cc9e2d572aeed\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"80175870c795ef3e\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"4837216cc1135d2b\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"5d3d54c34ccef860\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"935f2114437b76d8\",\"/knowledge-medium/src/extensions/core.js\":\"9d68289e57c208c4\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"76d05f2f2c60482e\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"07646c18227235a9\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"34b0ee847566f2ae\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"587aac1c277238c4\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"0fd63667675336d8\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"3df07f486ba8a8a0\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"24d44244fec95298\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"3ebe1c232aa63673\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"4fd3e2683df53a31\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"b4582d23c835719f\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"579266c1d83798a5\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"4c2ea29be78a8c13\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"1380e57f95d4a75c\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"2739b349ce17d448\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"d05fd426a5e1c395\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"75ba54325f00a74e\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"1af0876937d21800\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"3fb0d56746ea9b9a\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"9dcbda8510496e51\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"fa20e6000387bca9\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"16a835d7bfa642e5\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"e1b792c5e73fd9f0\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"5f2e9ec91a1adb4d\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"1739f11b8688ca30\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"82d06c2bea641073\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"5e378726b9e0e1fe\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"feb3d709ec2b31fd\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"3d9fca53b636c6ee\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"1603e9068e161bff\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"e3b84ba6b866ea5d\",\"/knowledge-medium/src/facets/facet.js\":\"84729bec760e4112\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"17a45bbc11918360\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"7def7f3c4eecea31\",\"/knowledge-medium/src/facets/togglable.js\":\"1b83e7584a4cc57a\",\"/knowledge-medium/src/facets/variantFacet.js\":\"ce1b0ed005f676aa\",\"/knowledge-medium/src/facets/verbFacet.js\":\"a2b08d23c5372ce4\",\"/knowledge-medium/src/hooks/block.js\":\"c9a0dfaf2b3b4003\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"9c7d9b3dd717b6a1\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"08ff3540872d86c1\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"177db98043c476db\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"f03a9f63ee78f03d\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"1c238c3c1ed5a4aa\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"4197a0e39a424e75\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"196ff1fc4b0feecb\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"a5c904fa69954600\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"c0597d5a27503b01\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"b72852b9462d4cfb\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"4db48ce3d528dcff\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"142a50bbd893f487\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"19886871cead33a6\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"8f7eb1cfffbd0f0b\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"3d49121417e1ef33\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"16c4dbcf4cc8376b\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"7cf9c4e55539a9f1\",\"/knowledge-medium/src/lib/utils.js\":\"0c78f926c0a6f09a\",\"/knowledge-medium/src/main.js\":\"c8d1a2ca60b23d7b\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"385534d8e892ee0f\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"cf7fd5e7aeb6ec30\",\"/knowledge-medium/src/markdown/context.js\":\"f8a85244c1b0dabf\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"79ce9a0bec3ce67b\",\"/knowledge-medium/src/markdown/extensions.js\":\"cd8d3f58feaacc89\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"313406749cd3543b\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"26f86ff7912e6411\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"0594c8aae9d5127d\",\"/knowledge-medium/src/minimal-editor.js\":\"bfb89135d3b6d3ff\",\"/knowledge-medium/src/paste/armedCut.js\":\"59f6bbbd11b70f13\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"7a33f1d06dd95620\",\"/knowledge-medium/src/paste/clipboard.js\":\"d84a05ec563e268a\",\"/knowledge-medium/src/paste/decision.js\":\"844ed81b4625ac5c\",\"/knowledge-medium/src/paste/operations.js\":\"4002d98075127ccb\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"8274e4ac93df0f41\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"4cd7620a4c5c25ad\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"dc86d8f1e176c846\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"128f417477f7902b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"b73bde63360dfddf\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"8736a0b6fe6d69c0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"8cb8c97c63b44d8a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"00563ff8bde1398d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"52c6ecd1c13386af\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0fdfd2d21a73faa1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b33a6576152f834c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"7054bce7c3b1e351\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"cff03858c719b388\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"4223c1d3142da441\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"71a3dd4c64b2b07f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"0a3013bd6ef1ecd1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"c72ea02caee49770\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"8408b7b3f35ac7a7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"af06e548de422e5c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"cf271828d5ccaff2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"e9f35a6d23b0f3ec\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"590ce74a7c0fa83a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"af16de2de810a9d8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"2bdd2656271496d1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"354d739771216f06\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"96b951e18aee9cff\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"941b7f4dcb2e1fc9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"a1b8956ef2f8a1c3\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"c72becf221d56ecc\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"410570198224864d\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"a931b413c16343c2\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"2b69ad5ac93babbc\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"b32f04c000b2f855\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"96ebe015f7ea7b84\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"e1088f60bc1ac1b3\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"a8383ffeedaaeb63\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"0fa60dfe8778e19b\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"0051b53e5eb130cf\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"0c0edd4bb9551770\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"78265d3b6c76bc01\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"e9c2586b2b46eac0\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"0d36285109d406c6\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"ac8c30ae638b87b5\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"db4452637778dbf2\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"a09db81a6bc3a55d\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"e69798edd5f2c9d4\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"036d4787181d200d\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"aa95053c7613fc78\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"568eb61fc5d49cbc\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"bad5191d95b3c490\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"664e00b683ced82e\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"373bf825d16fc5a3\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"a4bcfbb3ca99a543\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"7b33bb223815f1c4\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"29504755b02d53c4\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"25b84eb7753223c3\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"7c999d7369f86c9d\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"2a7b4aba07d19556\",\"/knowledge-medium/src/plugins/alias/index.js\":\"e74941b2d1a7fe8c\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"35bb57a016d55a9a\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"5b4c08f701bb8318\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"d110f0a208b4c732\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"edaebc0eed82c1f9\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"7b38209961ae9a20\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"b4e2b5dc6b0970f2\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"c58403d6453a1da4\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"2551bb4f565f29f8\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"334e8d2efffeb2db\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"67189a36c667e98e\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"2afaea395f4bf190\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"80baf7d38c2e7dcb\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"3a813a251297eb59\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"e7f8242cb98e9a3d\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"40a902eb3d33e7d8\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"adf6752fd1ce1f7e\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"f629608cf2ba6634\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"d29de3b5457f90ee\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"57aad1690d6950c5\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"821083f631e3672d\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"c6417e27b3ab545a\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"c3f45b0c93ba0d6a\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"0e398a984c9da989\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"7b704e1e7ecf0f60\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"f770dc86cc02d275\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"b44bdf8c3b5e2f5c\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"618c6eba94a92e31\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"673473847c082b47\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"1e099437762a9f85\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"d2926ddcba09b3c3\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"e7799e3f9dda56a3\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"bab87d22696cfbe7\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"f0bbb22df5278910\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"3d1d766383dfdcb2\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"d6c190d13b718b36\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"c798e7eccddb3150\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"6610f635ddb3a21f\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"b60c3f43ccd8a0cb\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"b1ec192ea4270e7d\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"29ccffd3cc1963f0\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"371bb178f5d3dd53\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"5de6b16c27a30f4c\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"216ed97f62175917\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"178140770d7cb4c1\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"6867b99a082d93c2\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"7855fd5cff4b5a18\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"160012bb33bc4a64\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"f3d35a6abb6c9f2f\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"393e450d37a25a71\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"cd9ba5094967e68f\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"21a52bcecc7dede6\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"46ebebf7ffc6a7ed\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"295672c7c44864a3\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"0e06e68d14babc84\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"e1db167fbdd29a68\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"be6c2963d1e54e48\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"0731ef29ce79c630\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"a8c9c1a2bc7b60a9\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"14ebf2ff06730107\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a0a8f8a2fd668d79\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"0fb7cb0c5a2b52ad\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"8d0352e94fffe3c7\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"b93458f9c47ee4f9\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"cdd312b1e69051c5\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"c314361021fbbb8e\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"f0427cefae183d3e\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"553a1a27e7b9fc09\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"0540810571affa44\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"8171f7ca9d84a6d7\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"7ef573b8956db1bb\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"bfa424fac420bc9b\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"89c311e790a6231d\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"6473952fe47e7b90\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"a1c2818c536ce896\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"27fbbefc7f60b0aa\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"e5989a1647ea328f\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"bc1260cae61c565b\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"7924c7bf722ec74f\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"11b8ea48ef580678\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"76dfc28c591e74e2\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"05714a5a65a9a36b\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"59b4c753948e39e3\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"2ee95a44955e467a\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"3c18ba30b1076196\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"99f5652b882e179e\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"8d26188d923ea0ce\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"552fad822c843d7d\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"3fb974d1396ad901\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"eec76f34d40c16b6\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"c6aa7140bcb0b874\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"22d7b48b7915fa7b\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"481bbc831a07d0dc\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"bbe39c30bf25e8c9\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"ade622847e5650b5\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"2a354ff113c062c8\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"7fc6a1ef5c185b1f\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"54848e7c847865cc\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"a901d419d78bca00\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"334102f9c50cb1d9\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"76bb05ad94caa3d9\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"1d9e9af57c539418\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"3f5ed223be1420c8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"7122078eaf2e85b7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"b19bcbfa9bf4d296\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"4356e36791d6ccc1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"a43e743fbfadd4eb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"9318de3fcf590c3f\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"47654361b0d10c0f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"7f57f1e190937b40\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"27f8844107b854ec\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"63d2ff441e1eacb3\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"e8aca34f6053395d\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"0d5581f9795641c3\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"4746dcf6c115d4a1\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"25f193da8b60c64f\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"fe91d0479db79366\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"64781ba7a85904fe\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"df623b844caca798\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"c4f2506af6b127fa\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"766542e987800a50\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"347406920b68ed35\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"fd9e37eba0d432bf\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"54396b1faac32309\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"eff529c351912a13\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"d840668a2490cece\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"25b1528f293e3ad4\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"b097b2ee1d0d5c32\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"38365a6c0d00dcbf\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"952ba5eb02b48bdf\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"ea0d8b89240831b1\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"63558ddf2f2715a6\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"009f0cf6050103c5\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"6f3a48077b9adbbc\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"0768ec88d416f51b\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"9e2662d99d8d433a\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"4423c845658db74c\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"ad32bddfd07726f9\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"cd658483608f8767\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"d63161b5dabed03a\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"838dbac25aa211bd\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"ef842484b1a362f2\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"511a32d74fc4af96\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"3c30057c7acd0b5b\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"45c293e7d752124e\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"526befad97317d88\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"9fa7a7d909abef7e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"60cf08714845b8a5\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"4c1e2b3c3bff0bab\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"75f23d715b0bb5e7\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"a89d60237b0e5c4a\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"0f351fe2bd4eb074\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"21327f12874bbff3\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"10fa3de78da4b3b6\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e985a60478ec4d33\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"1f57f7fb61b818fa\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"59192774267db752\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"4175e8cdd34e9840\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"5d66a62f118ee22d\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"cd662491a52b1089\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"26ced768c2be30c9\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"c33b24e5c6e07990\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"2d255eddb77a7ab1\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"37bb43cbb69cdf38\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"94e00e9dd8e8b1e9\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"d513b5f9ca88c2be\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"f8221cb42467c4cc\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"18882730b891daee\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"21686d646089c535\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"5d21aa6d69e4ae71\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"8461da1ef8a362a8\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"d13face842a0f5f4\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"8e662bf4dade7929\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"cecb331e2036cb10\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"6c99aafb1bede64e\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"200784db55b8cf7f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a3f6ba17b7aa79dd\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"9f250db343f4c23a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"6c9eb4b074014520\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"029f72c1f07799bd\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"f2400ef5fffdba0f\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"ccd632df96dd68f8\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"7178e24cc191807b\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"6e5a5be1c0aeaa89\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"478df6359be0c8b7\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"0a7d64fc1d237199\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"0e49593c2a517404\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"e9ae769b277824c9\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"c5b8859d7c9bd8f7\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"008f7d66a03cda38\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"5692761f80f3c69f\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"d6435d1b56fedd10\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"34fd5b64b4a3d031\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"aa80c0e79eced502\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"ded4b3c4ef8cb263\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"c508025f25c96182\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"a06fc948784c4612\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"b07e6bab0cb05a43\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"fb355e06105e8ad7\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"98be40d5c7bb6563\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"8bd9ba6878c8d453\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"9735fb20c4b6374c\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"fb81859d00bf2223\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"2726eec1bc9ea187\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"7a68df6aaee816e3\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"697b241dc4a02013\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"8fa75cb1eef792e0\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"8fdcd7fff8d6af74\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"496a13eeb0742e27\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"dfa3ad3d4f8754d8\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"2f14e63489a6d139\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"08b4d1df1a3b92ce\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"54c9b778de480cce\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"3600bd913ef5e29e\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"497f31a0088c3c57\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"5e236abd3fed93fc\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"e4706f25674c57f5\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"d3edd4ce0eb63a81\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"5e842a34bdd32103\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"226588b538ae8412\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"3084ddb11b5476a7\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"214d3f1ab38359fa\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"02748d3453c29830\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"cfdef8f5f5edf35b\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"a5bad45681fa8e51\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"180f9a219fce5b3c\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"53a0b44a16314857\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"3dda54a90425530f\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"75e1cd5b72de9aaf\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"1a639b11d56c1f11\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"c4b10a2c65ec939d\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"22585898202a0212\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"5768067e284a7fff\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"47ceb80c22b6dded\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"407612b52e309089\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"060737523dc151ea\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"7ae144dcdd7e2fbc\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"df0a74d067d4d5fd\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"0e8c0535bd6ce0d1\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"a62813312494d7d4\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"4473606fc1f0351a\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"92b7bcefb7d6c570\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"2be55f92878eb80a\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"c5d293b6d8c4905b\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"2816e47f7835a7c6\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"1db1e2d33f3eb08b\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"24d475099bdf126a\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"04131e36d2f8a77f\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"a0aee8db017605bd\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"46e09b7fc6bb9857\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"d87cd858c91bcaa0\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"418841998c16d2a4\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"e1460a8a98ccda8c\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"3d9054c6cccb8b15\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"8caf49c614651756\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"b1442edfabbb8766\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"27db91f6b3e841d0\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"1457695548a0d5bf\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"afac7b498cac04c0\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"a72f93bd162625e8\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"8e79ccf6a0077bad\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"1fdf5524825a3f26\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"261a75180abf5c10\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"1f14d0952c65e4ae\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"03f84e92157f1bd4\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"139de63f7d185516\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"b07d9a47c9bf702d\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"f7b9e16dbbe5a30c\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"6f5a419fdb7b694e\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"5f77086c077e2e64\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"6395b92e37914f2f\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"026d7cd9fc1886a0\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"1e58a0f631e93635\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"244fab3a64b7f1df\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"5a12bf9bb0ad56aa\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"6d5ae18c5901ed05\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"a7f64797c5c45e18\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"cf29dcf46c6d1a11\",\"/knowledge-medium/src/plugins/geo/index.js\":\"aa4748d0979f9bee\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"4b4adcb5c8443742\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"c3309fc833bca4de\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"372cd5758a43ae2a\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"c9da44246491b3ae\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"91a9408997e1c854\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"9238f5a1e57f34a5\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"af8f50ffaa03d25c\",\"/knowledge-medium/src/plugins/geo/query.js\":\"282cf5699c0eeef0\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"bde6abf264a15cb4\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"c0019b90678ee701\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"00cb6d64f8d98d5d\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"3408c65e628d4d35\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"8bcf8015e3ebab33\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"2b9411430d9099bb\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"f13903ab7da90a88\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"a3aa5ff9ab9edaad\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"af0811d0bfefc24b\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"30b762347c475337\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"1cca32911400be59\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"8bbd215d2fd91173\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"844dc7a51753dca7\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"6e65a50177538b65\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"3fc25e4c9f907922\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"46d50995ea7353e3\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"65eb7402b3ab6e8d\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"e3e8568a16904fe2\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"0345933c7093737a\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"b4825544669654f0\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"20dd1c20fc79c147\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"821428d7abeedd4c\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"9ebee1b9d4a7806c\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"992a4828158d540b\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"bf345d2253a1bd9c\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"03bc4c253a4aced9\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"98b5b2920e7b2b1c\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"6d32f28effe55448\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"8e714c3b574d917b\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"12b68a4306102913\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"1343ff7fe99fe588\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"98ebfe26c5bf523f\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"2c839aa1c6f09e19\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"3e0a76e91ec63aad\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"e3682ae4cd28b7e4\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"1a2ed0e668664abb\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"bd4275a8dc317fa3\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"4d6c01c7defe5be0\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"f15fc4dd80220f37\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"ac3f0af70bd79bc1\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"80633236e28c079f\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"ee2d313eb36d3f84\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"aced82add27f3557\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"57d0ceef34d0f77f\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"f347417285b5f4de\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"7a4b3a381b726a93\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"e6dcc38f2ae926eb\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"990f9e03679f834a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"17f60f039b15b16c\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"24be23b67aa1c891\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"6196fa9fc705717a\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"4d3ec500b4b0e449\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"07ca2dca100cf2da\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"30bbf7a21f0b93f6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"a7fae7544136687c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ac1782b5b9665348\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"aab8aa6545f25859\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"0bcfaa992537a590\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"892e051b5d52959a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"d9121ade2508bbf1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"0f4fdc59c15c42de\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"0b3f1a4d3bfb8843\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"bfe18deab93cae17\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"27ec9ca9824591a0\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"3c6c909fe6f2f432\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"119dc5cb7555e2ee\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"1a5a3878772b6376\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"75e1b5590b248baf\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"492cd0fa8bb2d66a\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"0ecc4c9c275f1049\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"744ef9efbd9d4e17\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"29147385320bff25\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"ff1be22d4e8d9881\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"293f555385f0dba9\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"4806ce297a9f4a58\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"b9f96af7ea0f5e52\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"ee3452ab658d4705\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"4b54bfea7d390989\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"1aa559c8086cc199\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"38386f525aeab688\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"bfab928655405c38\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"fe237f0bd69699c3\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"bfeed2359381e71a\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"56139b4e5d38702b\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"96a08b3bbaf1e342\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"5dcc63255aad5a2b\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"977e5b0c2bb47d7a\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"d650250c5aca1160\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"f3aecba4be2f1517\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"f527dbe6e75adbb5\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"73b336d0aa2b487d\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"7fc4c1a65e30251d\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"a0a78e6ef990d4fb\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"adfc75f572d41586\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"9633ccb8e625a86a\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"ab81cb02ac6a3023\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"71f17b02aad0d5b3\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"24b39f5cdffaf483\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"f160b6451b274519\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"e68e1e9e372359c3\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"d1498a9e65c44507\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"6add008aa21e2dd7\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"d8c1f32a79bad80d\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"20b98cba2b1ae6d6\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9f5434b3fc3fff7a\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"7258f9719ccd47c3\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"49340814c7f0ae4d\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"adadaf4b7cf82206\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"4910ff17b7a83360\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"18b7c393a5b9ae60\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"c0f4612bd3f968cf\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"93efb2dab9ca1d8b\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"9c925b949b813313\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"27edd95e7d20a280\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"b205b040fd3c33e2\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"9a6f7e28fa6cdecc\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"cf60d089a620ac03\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"ca08d63a895bc787\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"6e58839f11a2d570\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"840715a83bde5bd2\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"967007959b40ca1a\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"cf2ee840b7879d05\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"0543fbc23742a715\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"35ed1e3a8965f48e\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"3e3d6969ec1f3dc3\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"5d516dee6b48155e\",\"/knowledge-medium/src/plugins/recents/index.js\":\"19e6cb8daf2b0fc9\",\"/knowledge-medium/src/plugins/recents/target.js\":\"7f9cdc1756861c99\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"184e0243bbdeec2b\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"cb79e057bb787775\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"98a2dfcb63b723f2\",\"/knowledge-medium/src/plugins/references/index.js\":\"972fd11f69c2fa3f\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"85d63f2ff85042be\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"51ee619f7751f197\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"32b963a090dc04eb\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"cc80608f7385d0d1\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"afee915a64fbc240\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"8786fdc6040f1f8d\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"05f5cc9c8370f4be\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"7f83fc3cbc299d0f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"57a57775dd3c7141\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"0b12e3f079afcd0e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"0f2803e301c1db4f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d0794b234db7fe24\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"79b01b58988d445f\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"e872be06242be450\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"72befd73e8ce784c\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"156a91099c1f3c3b\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"33f41ba1c7688a6d\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"c222dd6a5c6d795e\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"d675142f4782f5aa\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"0745ed5e24bc9297\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"03e17add21b7007f\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"c6cdf4bfcf41d1e1\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"843d5f4469389e2a\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"54f765f6a9ab58c5\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"54ad33b00e35c631\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"7505680a3dc8f420\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"dce85cedb35ff33b\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"9fdad34ba7c8b042\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"e2a772045b343393\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"4673392bf187fb0e\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"fb2a7ea8c91c4414\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"decbce5cc0e3abcd\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"205aa8075a475fc4\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"12987671fcc49572\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"7b47a365b3396eb4\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"48f53a16dbd48c0e\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"70c2246ce1771c99\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"14d9aaa3629adcd9\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"f48c35e2ca927cdb\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"d8f8fbaf279fec81\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"d7bbaad994155762\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"6c561f870a042cf5\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"4fe5518f2abe2c3c\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"c5a0ded95224f2f3\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"507f8cb748eedace\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"240d3521fb9206ba\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"40408b5e7931bd01\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"c5cccd20d2c6e98b\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"65046fe2212e2412\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"a922aa1da284ce97\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"897ac6f85342da7f\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"170c7505f432296b\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"c56ea4c92ef7cdea\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"213de32d6bbc7259\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"454cb5902a51b6b2\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"fdd2d3ecde222594\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"6537b8365d24f43c\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"33166d60124b34e9\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"8fa8bbc986602654\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"726e89005f2abe00\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"57aaa6a75291731f\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"b92237945002b449\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"8a1881bf69835f96\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"176d613f85ec2385\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"28c6ab1eb3f66ef1\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"7e4c5ea4ccb7d78d\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"a0ff7463224253c9\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"088a17263b534b4c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"ec2052e27c1516dc\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"afb41eccca424cdd\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"33209f7b5b5801bf\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"0593bd72986259f4\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"2b0c8a815acf941f\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"591711c2d3c77680\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"0c6d8957c65e98b8\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"51dcd3442564ccbe\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"804ed19154553fa6\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"50a0fc982f4e7da7\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"26f53e24d047f20a\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"cf5656477a186566\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"01f5892bd855aaac\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"e3ebf394f52856b8\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"33b32ce34e3a8d23\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"944b0a4f151abe1c\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"5beff0862de34d11\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"46dfd21e73f78adc\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"0e529b70808d42a1\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"ae9b8321ed3d8568\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"b9d0e00d86d90cd7\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"631df6b8a8feb329\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"daaacdcf1258b590\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"21a616f66a16c74c\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"f6c3b13e3e23b36a\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"481ca3d95be865a1\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"45fe7cf37b66fbb8\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"36e828085799cfdb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"42780bb869e3bd0d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"b9757ace72fbdaac\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"3e14e6b2c9071308\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"3a92cb3d2d9b20f8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"2bfd716226cb5fa1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"7823463baa98da2e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"ccdeeeda73fa5514\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"3d4573bacfd54733\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"ade5c859510d30f7\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"591efaf8d4c2f65f\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"e719c3efabae8a15\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"d44939f36a9453f0\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ec8c63d43cd3d524\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"053542a555d2e1cf\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"611359f60c45e818\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"b6710578304496aa\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"77b438d6b1fd0197\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"874808ddc010f474\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"4f28ee13e920badd\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"32ed3c073e2f23cc\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"50fad39952e6ee0b\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"7e95258a808264be\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"9ca1a8ab6eeeabb5\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"10dea03c5a8ddad8\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"f4b11234ac451888\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"33621c05ec001dee\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"1a239fd97b5f2fb1\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"09be9873d47f0309\",\"/knowledge-medium/src/plugins/tables/index.js\":\"f07cf467b1efa215\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"50d33d8321bdf9b6\",\"/knowledge-medium/src/plugins/tables/model.js\":\"29a08c4ac592519b\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"42b4eee53933baf8\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"066beb30b0cc52b2\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"acf955d552c77ebf\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"f54b1e705751f8b9\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"0b53be4392b6dfae\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"08ebba701612b645\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"5ea6c10dd6d3dd92\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"a65ac4f5f9270033\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"4a9aaf14f1c224ae\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"5928ff8f255f10f2\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"e2cb2a4378f691cc\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"37b0524fac1e0713\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"43d0ef64d026a4a8\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"38c58b4d4c757b5c\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"a70d1413806a0d94\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"defc470a55b4d856\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"3e7b3395abce619c\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"2b16f00c9b22e906\",\"/knowledge-medium/src/plugins/todo/index.js\":\"96d02edf680392ae\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"71ced739e37921bf\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"bc6b99834cec270f\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"459973006f154806\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"0594236a55329921\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"0eb6e81d1d6516db\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"d37d199a5861af2c\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"d61b1b8e12b7d744\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"ec8f31cd1569cfb6\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"497c835ab4822a87\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"ccb1c3049ffd2a9a\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"de96256726e9db4d\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"d88886992e7cc742\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"6a167d08331d3711\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"1a7add270de1c59e\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"99afe814686e9c2a\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"8fea9b6427f43bef\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"cdc74635093369ed\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"eddf85081cbc9676\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"f6eda6ee19b965f9\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"8b3e4b3b454e1dbc\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"e237eeb2e68cc6eb\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"9f4f82b3fd20aed9\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"59c2e4b7f9e71414\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"2dc5a4616f674434\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"0096205576b40e83\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"e0247dfd4c5f6ff8\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"9307bf3f5b36f9f4\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"bedbb8f1e0c4bd6b\",\"/knowledge-medium/src/registerServiceWorker.js\":\"22addfa451945a95\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"dd6683b03539e1f6\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"abf5eeed3e5d3985\",\"/knowledge-medium/src/services/authStorage.js\":\"b6c7939fe7bcd9fd\",\"/knowledge-medium/src/services/powersync.js\":\"de3e2ecaf4b77cff\",\"/knowledge-medium/src/services/supabase.js\":\"dd42135368c222be\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"1a0610b8c32ca91e\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"d76dc7d7bf54730e\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"95b4a461169e57df\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"78158e13dc7d432c\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"f6e9eeca98969623\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"d776ae8943fbe284\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"95c18b09f889fc2b\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"4ed35503ca07d0cf\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"3545bb3472178259\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"68260327b1951f88\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"5c22d8e0839dafe8\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"676227b5d7d699aa\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"a4ef4ccb89d1b820\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"e2295174883c9798\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"ee80524bdbf0387d\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"be0e8bc2d3101186\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"c24ef6c382a80005\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"09e93e49cc8d950d\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"fc5b07a28d02c1d6\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"9b9379c85d38ae58\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"214046f535eaa0b1\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"02155cf806d2378a\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"44d8a53937878a68\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"5b2cedb34c850e44\",\"/knowledge-medium/src/shortcuts/types.js\":\"871c601d464062cb\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"bb5b66e2bfe8a487\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"7dd8f791b4d8ad5f\",\"/knowledge-medium/src/shortcuts/utils.js\":\"6fb25c1814ffd901\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"05f763c56d4bc872\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"b7b6f032a5ab2925\",\"/knowledge-medium/src/sync/byteTransform.js\":\"fe30a520334f9061\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"a6a168e11afd0134\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"726606d91c9643f7\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"6ecad9551e7c8319\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"978eacbf26827d37\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"7a1d1616d585f5ad\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"84ab9699ff20c515\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"5a7465b225f0be3d\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"5573693a3ba3ed25\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"d6853d1bfe5df7d9\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"30d94f61e047fdac\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"8a785b4be409a5b6\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"b32ce89df1effe56\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"1f2329c0796e4bce\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"ae9b98d8dde89e4c\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"e5a09243c173fb7d\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"efa0f49f507b897f\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"df61a1151d819bb3\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"435ec3bb2623d5d1\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"fbe6e65c52939bb8\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"1adc11be07d71d8a\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"f5da6d10dc0c0555\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"f649d7a782fd5cdb\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"f0fceb9245c5e043\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"5fa9b6c2872b62f2\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"fd259c08f6e7d535\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"62d0716306ffefa0\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"d43951998af52a2c\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"b1808f2cddcaba57\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"8b7aaf93b8660ecc\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"7598ca851e4c44e2\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"5bb3f043310ad6a0\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"16dd2cac0296aa73\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"1c68b043eb6f7ebf\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"17bfca5f8e4707f9\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f7a5df2692f09514\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"9f43cd433548407b\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"22397e94fd61669e\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"6b1a652b8924fe7a\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"d42da707289023db\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"eaf30666122c5fcb\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"9c839e10016752a4\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"82eb5cb0b214f166\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"0c3072563bd6e801\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"bed553da4f58fa5e\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"97ceeca89d1af803\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"7ff1b46342ce3100\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"ee3e2c3d83c0a3d7\",\"/knowledge-medium/src/sync/transform.js\":\"93deb172bb286ee9\",\"/knowledge-medium/src/themeBootDefaults.js\":\"22d16a57995e66c6\",\"/knowledge-medium/src/types.js\":\"d348d8a8914f7fd5\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"0d5edbf2a2e29159\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"a8f9a79885bc17d2\",\"/knowledge-medium/src/utils/array.js\":\"0aed4f4640c2fa5e\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"fb8f010b911bc248\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"76afe37fd0a27614\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"4a4f6f49370a4436\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"e063a674039f0827\",\"/knowledge-medium/src/utils/callbackSet.js\":\"38af004a1f1f2828\",\"/knowledge-medium/src/utils/clientId.js\":\"4d9b30b7c19b05aa\",\"/knowledge-medium/src/utils/codemirror.js\":\"daa36154d6b27d03\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"74daeb771963f498\",\"/knowledge-medium/src/utils/copy.js\":\"6f3590a0892bdd82\",\"/knowledge-medium/src/utils/crc32.js\":\"4f6a69a274300811\",\"/knowledge-medium/src/utils/dailyPage.js\":\"53268585a825fd91\",\"/knowledge-medium/src/utils/dbForensics.js\":\"b9e569a015cad611\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"391d73ba0230b406\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"b77cc9869ae5c0f3\",\"/knowledge-medium/src/utils/dialogs.js\":\"f181b3645c38b0d2\",\"/knowledge-medium/src/utils/dom.js\":\"f589e111601d6e78\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"27bafa0562ebafe4\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"9b1893c59163fd84\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"07601578aaf41132\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"c311dfaa7ee3498e\",\"/knowledge-medium/src/utils/flipSlide.js\":\"b4d07e926365198e\",\"/knowledge-medium/src/utils/fnv1a.js\":\"23eaf9c9f92273f1\",\"/knowledge-medium/src/utils/formatBytes.js\":\"a3a8ceecbef42588\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"58def181abc79f61\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"1cbc418c57ab0637\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"4999cfd0843afa5d\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"b40a18917a3b248d\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"2fac382e2834d346\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"64625cbb12480700\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"148f003f70938447\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"df067ea79e25c9c3\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"b9efe5bd617948fc\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"cec803b69461cacf\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"a6957554e6cc84c0\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"e1bfc02262902c39\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"36c713214e591aa3\",\"/knowledge-medium/src/utils/markdownParser.js\":\"65531cef89adfe3f\",\"/knowledge-medium/src/utils/memoize.js\":\"cae0b7f2f448bc5d\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"c0f56c2649030827\",\"/knowledge-medium/src/utils/nameList.js\":\"08fa3bb527630071\",\"/knowledge-medium/src/utils/navigation.js\":\"b9bb3020c4e884a5\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"d42830d6a0b9d7a1\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"07dbe9b04ca7271e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"c116a9a338c39daa\",\"/knowledge-medium/src/utils/panelHistory.js\":\"b10d1cb0072f2dad\",\"/knowledge-medium/src/utils/panelLanes.js\":\"40b031e8ac90593e\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"232d040082a05684\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"11f919e0af669271\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"092000e2b4004e1d\",\"/knowledge-medium/src/utils/platform.js\":\"e629979ef238ca52\",\"/knowledge-medium/src/utils/pluralize.js\":\"02043176ace241fd\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"78645c095c9516f8\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"2497dcc721208883\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"67b2adf7e72b9def\",\"/knowledge-medium/src/utils/react.js\":\"3b0381908b34b235\",\"/knowledge-medium/src/utils/relativeDate.js\":\"0a70a63881c706ca\",\"/knowledge-medium/src/utils/relativeTime.js\":\"192f2f30396f5752\",\"/knowledge-medium/src/utils/renderScope.js\":\"471b77c6f8c5efa0\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"8b5dd4e6cae64eb7\",\"/knowledge-medium/src/utils/routing.js\":\"a6e2b3378a7adbb7\",\"/knowledge-medium/src/utils/safeMode.js\":\"660b7fff4f846d1b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"12c6ed9c00976b4d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"bfc0c1bdc98c6465\",\"/knowledge-medium/src/utils/selection.js\":\"a572b592bebed314\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"1453fe1e2079a1d6\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"813d35497f0ec45f\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"bc5927cd2c4954ff\",\"/knowledge-medium/src/utils/state.js\":\"9b73432ffee2dc58\",\"/knowledge-medium/src/utils/string.js\":\"981b3c29dbdc0bc8\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"ba29483d4e7c92e9\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"7f2472fb408084b5\",\"/knowledge-medium/src/utils/toast.js\":\"2cfb308cf66d2f0e\",\"/knowledge-medium/src/utils/toggleStore.js\":\"e8b9b1bbb187845e\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"019640355d0ea057\",\"/knowledge-medium/src/utils/userActivity.js\":\"f0f77446a3c3cf8e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"5734d3fdba29e865\",\"/knowledge-medium/src/utils/viewport.js\":\"8ba5eb09123df47f\",\"/knowledge-medium/src/utils/webLock.js\":\"6493cdc98c6b52fc\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"da7d6fb1df5bdc2e\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"728e59bfb0e4da6d\",\"/knowledge-medium/src/utils/zipArchive.js\":\"b6e5fc8847da7d82\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"b6508094c4b0e8c8\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"5b3f75055b203b1c\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"541ea34e937d8b88\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"716d9cae26dfc1c2\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"682fbf18f03d9983\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"685f15833a7ea4f4\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"a62341940e7160cd\",\"/knowledge-medium/src/vendor/react-dom.js\":\"4c3717b5872529ad\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"93241e34edf288ae\",\"/knowledge-medium/src/vendor/react.js\":\"6883a734a7be894b\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

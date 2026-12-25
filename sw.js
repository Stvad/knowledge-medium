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
		buildId: "5b0f99bb7fb5-8bed5a45",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"52709cdbf6004861\",\"/knowledge-medium/index.html\":\"52709cdbf6004861\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-D7QHkb69.js\":\"74664c2f2d90fd21\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"53763697bbdc77dc\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Cunhk8Du.js\":\"da1e61eb0b24a832\",\"/knowledge-medium/chunks/FacadeVFS-BexDJoN-.js\":\"ae0a43fdf0afba05\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CPd5AylL.js\":\"237e7b387272a4ae\",\"/knowledge-medium/chunks/MemoryVFS-Dbq0u2jq.js\":\"57de84e5227412bf\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-B89k9P7c.js\":\"695da23f58455e55\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BMX4uUXB.js\":\"f23af24ad8d61613\",\"/knowledge-medium/chunks/Preview-Ba8NHsaY.js\":\"60449c708ab4a469\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BcSJHpjb.js\":\"6e4d2e37ae6d3265\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-mAruGg3U.js\":\"fb0f5d2c9ab7771d\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-DGJHUgdM.js\":\"10d41611e30cc80c\",\"/knowledge-medium/chunks/freezeExtensionImports-H-VUlg1w.js\":\"03e163d57ad5df11\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BTAMQQsF.js\":\"b4fc64070a0ec8c0\",\"/knowledge-medium/chunks/react-BZXJsFzK.js\":\"9d23bd66fcbaadcd\",\"/knowledge-medium/chunks/react-C6K-K-Mz.js\":\"08e12e5686e8a1c3\",\"/knowledge-medium/chunks/react-D3LtiD5j.js\":\"098a91aa83fedd0b\",\"/knowledge-medium/chunks/react-EYrbhILQ.js\":\"1310a3ec2287cc34\",\"/knowledge-medium/chunks/react-GGiLGVUa.js\":\"cdb44e6ceca54976\",\"/knowledge-medium/chunks/react-U8G89ByY.js\":\"fddac806624ac0b6\",\"/knowledge-medium/chunks/react-_aRDc37z.js\":\"3e35f1d90d117a62\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DJz--MdP.js\":\"cf6b09344e2ceab4\",\"/knowledge-medium/chunks/react-dom-server.browser.production-5_bdZeOF.js\":\"d7a725ef891ade2b\",\"/knowledge-medium/chunks/react-dom-server.edge.production-3SCqgxjf.js\":\"e7ca29c561413072\",\"/knowledge-medium/chunks/server.browser-BFY19Z1s.js\":\"4f46cdd8111b2670\",\"/knowledge-medium/chunks/textarea-BaJ8tF1R.js\":\"dc955a23a6a8b176\",\"/knowledge-medium/chunks/ui-BdsgMHgY.js\":\"399bbf6a74945492\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"55480a05d373b8fc\",\"/knowledge-medium/src/appUpdate.js\":\"412ba9eba808cdb2\",\"/knowledge-medium/src/appVersion.js\":\"7e3686a341a2e0d1\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"24bd7e9ffbd5f5dd\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"80a80e937905b7c5\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"61550ab70bd2d5c6\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"d80a498d4bc6442c\",\"/knowledge-medium/src/components/BlockComponent.js\":\"288e8e6804d915fd\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"e839a275c9122521\",\"/knowledge-medium/src/components/BlockEditor.js\":\"119af6c2fcdb00a1\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"d90741bf181683c1\",\"/knowledge-medium/src/components/BlockProperties.js\":\"fc715efb23f63052\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"30807fd5ad2ed86a\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"c1dfd969033f764c\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"cfc67c33931f0921\",\"/knowledge-medium/src/components/DividerHandle.js\":\"243daec70c34c5d9\",\"/knowledge-medium/src/components/DraftEditor.js\":\"120f1eaf4122d27a\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"41d9560fc55baf0b\",\"/knowledge-medium/src/components/GutterPill.js\":\"8b1291cd19798383\",\"/knowledge-medium/src/components/Header.js\":\"f4b154632508e1bc\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"6568bee88b7d74ad\",\"/knowledge-medium/src/components/Login.js\":\"f92a05cb8077e956\",\"/knowledge-medium/src/components/SourceReview.js\":\"d00eb67e587ad1cd\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"d70c4be5e1a7c615\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"a6b36e0a9af31a61\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"c674bf2dc0387339\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"d3f709e745dba704\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"5915f812f5125653\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"28337734ed597e72\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"ec3a7091b1e3dbf5\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"8bcd0283bf067dd6\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"9425dc1020cc55b1\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"a074f9be5cb6b9fe\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"bb969705f1993f8c\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"fdd52a63f01020cf\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"1802356960df32e6\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"78cc8a9752d5b94d\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"4f78aa38dd68fbe1\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"71d280469b4c0084\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"a6b9153aae692e64\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"d858e2b445c8f397\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"321cf1baac23c0a4\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"91d97dab5d28537c\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"e7f8165e6c354ff8\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"c79832f970ea2cdc\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"13e5ea5ab0e6b867\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"4e616949db76d53e\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"acf203d51f66946c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"00ca524823219401\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"c12d32fc9608f82a\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"3246ed9bd07839ee\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"60d68793acf526e6\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"daac37c70e352d04\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"a1643b457c3c4499\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"37a796dcf9a0acfc\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"5127ad4553b7460a\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"3e2cf61c8b2c33a1\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"08d5f57aae9e06dc\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"3bd8cc67d8a2f0e8\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"e94f06b5d96cf7bd\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"23d655764677627a\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"10a6be7c498dcb3d\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"bf3fdc9f5970b7c6\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"30c9cea4ca4739ca\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"d511c659823bf4e8\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"24b755e4c806bddb\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"6ae69143f1111b7f\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b46b81a6e077f4ec\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"dcffdb8df6d777ad\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"62cd08e2ef605967\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"4c6be80b546ae7f5\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"af04f0284ca9f59f\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"9b9e0fe6d12be3fa\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"961a5602aac72d03\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"eced7a443e6685ed\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"f5d6cc601724a00b\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"e48bacda7a91a980\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"73481b9a648bcfd6\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"1f9664ed8cd8fd40\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"924208e79b8db872\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"2326d80391e2df2a\",\"/knowledge-medium/src/components/ui/button.js\":\"cf03b9f35c284f64\",\"/knowledge-medium/src/components/ui/card.js\":\"8c86c62596b3471b\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"81a3b713bb8bde4c\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"014bc9c71f49581b\",\"/knowledge-medium/src/components/ui/command.js\":\"754b56811cbe0569\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"2597d0b161c4bc2e\",\"/knowledge-medium/src/components/ui/dialog.js\":\"4ec9698ffcb23c48\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"72ba148020513a76\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"9a200017691e70af\",\"/knowledge-medium/src/components/ui/index.js\":\"10ba42fc5196e3d7\",\"/knowledge-medium/src/components/ui/input.js\":\"afc2ac6c381687e2\",\"/knowledge-medium/src/components/ui/kbd.js\":\"dddea8e0e4db638d\",\"/knowledge-medium/src/components/ui/label.js\":\"4882bed2932b0c3e\",\"/knowledge-medium/src/components/ui/textarea.js\":\"6c5bca54636b6681\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"a231784537783d97\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"fa1b2867c2da560b\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"0fadf9846aef14aa\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"5d0c5bce9daa13ef\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"5ff581b6951732b3\",\"/knowledge-medium/src/components/util/error.js\":\"01bde58e93ccf945\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"041359e32658ba39\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"54007827f4a41ffe\",\"/knowledge-medium/src/components/util/suspense.js\":\"f4aa30192b887aec\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"7e4296f28f1822a1\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"33720dd06c1f0c0f\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"9be8f14891e01c1f\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"ca8f75be71e9702f\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"bb7d878aae285724\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"5782034da4dcf984\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"17401caaf62acb7c\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"87f6e5d220217bc3\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"cb91c47277373cf0\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"f2f1396b8863db7b\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ae6ee7ec0bc3b76c\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"a1c18afb7554b404\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"1f83996214af2add\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"ed32fc48e17393de\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"e1364a1af868ccf6\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"70d6d27374950f1b\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"4a4de302848fa0ce\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"90abf2c98426a4da\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"691ef8382b98e556\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"f9884ecd11248e83\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"394a2d2b991885b8\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"46058ca6153ba007\",\"/knowledge-medium/src/context/block.js\":\"e2d163f48459782f\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"d17ec95cc7f23f9a\",\"/knowledge-medium/src/context/panelControls.js\":\"5c9012c681cc5d7e\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"1dc3cf587bad5a10\",\"/knowledge-medium/src/context/repo.js\":\"01c85f9fc299ad8b\",\"/knowledge-medium/src/data/aliasClaim.js\":\"3c3da25492ea678d\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"1445212214845a97\",\"/knowledge-medium/src/data/api/blockData.js\":\"0ee8d9c68b2ab702\",\"/knowledge-medium/src/data/api/blockType.js\":\"0bf06419308aef92\",\"/knowledge-medium/src/data/api/changeScope.js\":\"2e81cbc51335093e\",\"/knowledge-medium/src/data/api/codecs.js\":\"8630a20e0b46483f\",\"/knowledge-medium/src/data/api/derivedData.js\":\"838a955f65edbd89\",\"/knowledge-medium/src/data/api/errors.js\":\"1c69d33b439b85cd\",\"/knowledge-medium/src/data/api/events.js\":\"1a7e4eb033c4551c\",\"/knowledge-medium/src/data/api/handle.js\":\"3f1fffdd289d08e7\",\"/knowledge-medium/src/data/api/index.js\":\"306a2f125c30765f\",\"/knowledge-medium/src/data/api/mutator.js\":\"d35de9d1639c4b8c\",\"/knowledge-medium/src/data/api/processor.js\":\"fe25f02cf77ee2e3\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"66c7fb94261f4c4b\",\"/knowledge-medium/src/data/api/query.js\":\"231aba13ef5985af\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"e6b9b83d2f0ee9b7\",\"/knowledge-medium/src/data/api/schema.js\":\"3f1fffdd289d08e7\",\"/knowledge-medium/src/data/api/tx.js\":\"3f1fffdd289d08e7\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"04e12aed3d8583ac\",\"/knowledge-medium/src/data/api/user.js\":\"71b8cc4e10b42324\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"f10fb3101620f271\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"4783532100b59000\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"a06131c98ca62a7f\",\"/knowledge-medium/src/data/block.js\":\"2cb7a62ff395666b\",\"/knowledge-medium/src/data/blockCache.js\":\"76d48044310dd38b\",\"/knowledge-medium/src/data/blockId.js\":\"802923078058b7a7\",\"/knowledge-medium/src/data/blockLiveness.js\":\"92d514e0247f39b5\",\"/knowledge-medium/src/data/blockMerge.js\":\"ce6057585f670db8\",\"/knowledge-medium/src/data/blockSchema.js\":\"18d58db2e0188ab6\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"c5ff481ba9155f78\",\"/knowledge-medium/src/data/blockTypes.js\":\"f857669b9921c934\",\"/knowledge-medium/src/data/childrenView.js\":\"2d2bcfdb98536301\",\"/knowledge-medium/src/data/clientContext.js\":\"eccbff7604b948dc\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"ea48d3e6c217c9a2\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"f85981acc118d516\",\"/knowledge-medium/src/data/derivedIds.js\":\"f552925295194286\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"bfb22bf893c7116c\",\"/knowledge-medium/src/data/facetBridge.js\":\"f3057003e95a13be\",\"/knowledge-medium/src/data/facets.js\":\"818d5740e7f88b6a\",\"/knowledge-medium/src/data/globalState.js\":\"598fb29eeddc7a0d\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"e6dfc54a66ec2fe5\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"d2751a89b3006970\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"8165c5b896f2792d\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"b39ec696c3a39dd0\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"78696b3ebd5efaa9\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"209c131e012a0a57\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"1e230dc191057999\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"cba8054fafeca832\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"23b367d5bd769955\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"9acb96a9598f8e7e\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"753ff8d0e76226eb\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"fc81483ca3527313\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"bb9fcf33e9c990ac\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"9c29c070622ff950\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"152ed1d152c5e3ea\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"9ee6641ed626b099\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"575a811eea10be61\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"908017e3da1f2d74\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"36d053abf2736bab\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"b775e0d863187736\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"af82917c5bfbbaf7\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"1c5f0316fe45eedf\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"55de5a132bd5550c\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"5b26f845ed03fc2c\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"627bf04cadfdf2e1\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"cfc86756dfbf5b4a\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"d5e1f76e85fa2699\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"755e6702332b5b7e\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"ce540b051c1f9df2\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"5e8dfa16edbda34a\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6329d401580d2d44\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"5f3e2fe9f649e981\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"c5845485d4eeb5a2\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"472d98be7f81ce86\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"5b8f7c5989859c75\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"cee2ac7a30139157\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"a5e8b3c34b4575b4\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"571805989eba633a\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"3c5653d5a89b6a38\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"28a686f7b01f7381\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e85c7645983d68e5\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"9ce3f8b8f028885d\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"a4cfbe3bdcff4f86\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"e63cc2f3f205970b\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"a95fe80e272e02c9\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"7c5322a4e8e203f4\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"a5980a04c3755ef4\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"2bb185657016c28b\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"6b22af895f4ae3a9\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"917d3b8251571984\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"e5243b1a0c947558\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"51236a7695cf5c6d\",\"/knowledge-medium/src/data/invalidation.js\":\"d404742e8e5aa11c\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"0ca8ba92accc3ce0\",\"/knowledge-medium/src/data/kernelPage.js\":\"746d1b6cc5c0b961\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"312e63962d5c868d\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"46488262cc10e4fe\",\"/knowledge-medium/src/data/localDbStorage.js\":\"01a8fcd7040741bc\",\"/knowledge-medium/src/data/localDbVfs.js\":\"071948694991611d\",\"/knowledge-medium/src/data/localSchema.js\":\"8003fdb8220ea893\",\"/knowledge-medium/src/data/maintenance.js\":\"72c34e7fbd65d8ae\",\"/knowledge-medium/src/data/mergeProperties.js\":\"28a8a5ebab552149\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"151c11c25dfdd15c\",\"/knowledge-medium/src/data/migrationsPage.js\":\"ec37d78dd381d361\",\"/knowledge-medium/src/data/mutators.js\":\"cf7566f7cabe7860\",\"/knowledge-medium/src/data/openEditorState.js\":\"f176bbc2e28aa06e\",\"/knowledge-medium/src/data/orderKey.js\":\"21d9918551dfe423\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"b4fe2f8287d0aa30\",\"/knowledge-medium/src/data/outlineSurface.js\":\"68c5473ebd823e48\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"6acb6fe1caab657c\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"3b3a31e08060a496\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"cb81f5fa8cd465aa\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"a83daf319c449d99\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"0ab5042b11104b08\",\"/knowledge-medium/src/data/properties.js\":\"fedec03f673b1537\",\"/knowledge-medium/src/data/propertiesPage.js\":\"755c0b16d3fe181b\",\"/knowledge-medium/src/data/propertyChildren.js\":\"6024c4fc72e21d3c\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"57b0122ac1c05ad5\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"1d7d9058827087eb\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"6fd4346c91fa3003\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"828c511a92a9bf51\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"834a8fe89776756c\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"6818fc682d0e501f\",\"/knowledge-medium/src/data/propertySeeds.js\":\"3f0befbc3e0f3c2f\",\"/knowledge-medium/src/data/recentsPage.js\":\"2b5720fd380fb9a9\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"8240660ad56a58ee\",\"/knowledge-medium/src/data/referenceBlock.js\":\"62a81ce7095214e3\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"77a2c73ada2a5a5e\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"694dff09f0b334dd\",\"/knowledge-medium/src/data/repo.js\":\"b04e0abe8c2b8f17\",\"/knowledge-medium/src/data/repoProvider.js\":\"1560e2349aecef56\",\"/knowledge-medium/src/data/rowProperty.js\":\"4977d95e47a7d5a3\",\"/knowledge-medium/src/data/searchFilter.js\":\"0852c7e8b34d602d\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"c13e1afbc44a6183\",\"/knowledge-medium/src/data/stateBlocks.js\":\"746255fd201d007f\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"5fc25cb82457fb36\",\"/knowledge-medium/src/data/structuralInsert.js\":\"6fdd61bec936db4e\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"1bbd6c73efb8903c\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"2649d5ce8f256aa8\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"ccecbadc4f2d8318\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"d75587e0cbf9670d\",\"/knowledge-medium/src/data/targets.js\":\"4bcf7769bbe8ba40\",\"/knowledge-medium/src/data/typeColors.js\":\"d34bdbd68739a9eb\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"4f04f8f79e5dcd2f\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"55caef0caec52504\",\"/knowledge-medium/src/data/typeExtraction.js\":\"86ac30a408b2a6ec\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"438d514aad4a2d4e\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"5b05755ad064cb43\",\"/knowledge-medium/src/data/typeSeeds.js\":\"5b4d26524a2baa50\",\"/knowledge-medium/src/data/typeTagger.js\":\"e3574615b25b0973\",\"/knowledge-medium/src/data/typedRecords.js\":\"2cbc8d34df34a697\",\"/knowledge-medium/src/data/typesPage.js\":\"8a750dbb452fddfc\",\"/knowledge-medium/src/data/userPrefs.js\":\"7668c12bdbe3043e\",\"/knowledge-medium/src/data/userSchemasService.js\":\"ead68490fad113d0\",\"/knowledge-medium/src/data/userTypesService.js\":\"6af73de49553c791\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"3cc43c875f466470\",\"/knowledge-medium/src/data/visibleChildren.js\":\"df0fa76bda753392\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"8b69c4def5bed081\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"fa58adc3d41dd30d\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"3db3c4667dd3b035\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"a6ae15747893c9b3\",\"/knowledge-medium/src/data/workspaces.js\":\"a0100d013208226b\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"f878a98c2be0b015\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"723625ce67472adc\",\"/knowledge-medium/src/editor/atTrigger.js\":\"7614e57fce00466b\",\"/knowledge-medium/src/editor/autocomplete.js\":\"e165fff2eda9396b\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"15cdc473bae26b6b\",\"/knowledge-medium/src/editor/contentFlush.js\":\"dafb2b8072556ee1\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"cb69b0dadf987f25\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"61c292a86b435885\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"1dbcf38cee57bb76\",\"/knowledge-medium/src/editor/insertImage.js\":\"e90b380a221ec1ae\",\"/knowledge-medium/src/editor/openReference.js\":\"519d04feb0f5e1a9\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"0a2e8735701e55f5\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"c8de9dd26bc52b42\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"b64631d030ecdeda\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"fde7fb78f5db84a2\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"a9b67a1f77f4f328\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"72079cdc8f3136c1\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"d2f77b022382a887\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"dc74545a6fbbaa51\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"629b44d08a57a941\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"4db519ebda6b57a7\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"07a712375a06ed8e\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"864e8839d4aa5e43\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"6b915be16e40a657\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"e928c7fe1ca5e076\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"d96d78c9f158801a\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"654499bf8a87640b\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"769ec6d07aaabe91\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"e7f84df68096be02\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"b062248ea48938be\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"12a256255eed4513\",\"/knowledge-medium/src/extensions/core.js\":\"fb2a325689914022\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"77c1d4266f259bb8\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"e69bd6daff02c9db\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"6add22875fc1b1c0\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"92e7d9800faaf7fe\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"c3eed97e2b42327a\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"b2562ba54f262dd7\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"9a31900137b465eb\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"e787012c1040f589\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"8bdd92e1f4634c74\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"80f658aa07ae7165\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"023799915eed286f\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"b948709638ab6936\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"dd2c30214f3e7457\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"0bf73418e687e032\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"b7739d0ff14dcfb2\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"a43bd4c433b42be0\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"d58c9b8bde63e253\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"0d98bd3c6aac623c\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"65c7081ebdd9177b\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"db0b6fd404d7754d\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"a0e6bba2b63c66c2\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"90ae4a4fa3a06d85\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"9a2f0a9e8a7fbea5\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"5bd9a4315eda4278\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"4ae812781cacfa10\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"4c46969a29486345\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"c34513f659175f3c\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"fd98ac5fae9fe8d8\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"de11831919cd5b64\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"d5878acfaf948a92\",\"/knowledge-medium/src/facets/facet.js\":\"893bbab108d69155\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"f9c0cce93dc5431e\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"9d2e469dde4a0c6c\",\"/knowledge-medium/src/facets/togglable.js\":\"5a9bef110b7e5147\",\"/knowledge-medium/src/facets/variantFacet.js\":\"782ba65397e9c2f1\",\"/knowledge-medium/src/facets/verbFacet.js\":\"171f17a6b089dffb\",\"/knowledge-medium/src/hooks/block.js\":\"8dc9fb36c6725ed9\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"2cd543550bbd11c7\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"f9bd842636a6bf1b\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"0a829f83382a2bd7\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"a82b6a89b41b336b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"a68597e1dc487677\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"7e523ca353321d4c\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"2b920b1ff77707ef\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"7a198036f9aab5a0\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"6dfef9da4a8e0d8b\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"62b80c1a59bc48f8\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"f937d8034e433e16\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"4424a7220e80ebb0\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"8480f85de98a88fb\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"ea578ec0d1e563f4\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"ba86fa6c4b04bd0c\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"2658f3e6ae070c4a\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"4277490bc5569ac8\",\"/knowledge-medium/src/lib/utils.js\":\"ec083399d9351124\",\"/knowledge-medium/src/main.js\":\"17e097e7b269cddb\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"eaaf3e02f488fbf4\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"d7705fe23051f488\",\"/knowledge-medium/src/markdown/context.js\":\"1aa482b61a16128a\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"9e6bd5e003aa61ad\",\"/knowledge-medium/src/markdown/extensions.js\":\"9e1d53559ad57e2b\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"a71a4a12fbe57ecb\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"a6ada1e91457f9e5\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"fce8dd7e0f889c67\",\"/knowledge-medium/src/minimal-editor.js\":\"12530a949ea7ece8\",\"/knowledge-medium/src/paste/armedCut.js\":\"cee81b0e2d07fe68\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"7e163dd8a4ceea1f\",\"/knowledge-medium/src/paste/clipboard.js\":\"503ddce261240f5f\",\"/knowledge-medium/src/paste/decision.js\":\"66dcafc1270826e4\",\"/knowledge-medium/src/paste/operations.js\":\"97ee48b52b09e8f5\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"e6f8e23bb0a7509f\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"1b6cae9790b21510\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"e9505f96b3d23c8c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"478828050ee5d1b3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"1222859d95bf9d81\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"5d4076a48169f89f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"6e740b456e4523c3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"4bc7db15d72e5633\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"13291ebd06525819\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"cc2dbc1b4d7247b5\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"544812374dd276e9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"6d0d2ca5301993a7\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"6b5c4bbd9884fce8\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b5a083f21a45af54\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"6a1030cea17d61ea\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9e84eb64c6f29a27\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"9d0efbc25dcdf82d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"94812206cbf70635\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"52d042c81ee2ae54\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"b3fab9962c508dd6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"b8bf7f74661e3d28\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"29154e518de82acf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"1968f20766899bc7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"196bb30e113a498e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"d984f0ae224f6337\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"670b8ebe79395039\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"464a3cfc96e7d551\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"38536b70dcc6a323\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"a1769eecaf0b20f7\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"72aa08db7dbfbf76\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"5cc466deeef8da1f\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"d99155f2ccdbf5b9\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"db1653b0995d7eff\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"10cd311cd97fdbbe\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"05305415105d4107\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"efd88159683d25e8\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"04e0cdb921b4bfb2\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"bec74b38d433b61a\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d9f19f9220769969\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"d6be4079539b3933\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"68c3433f94725aa0\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"299e40451dc76fe5\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"ecccf4ec75130cf0\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"13eea1a7a16576bb\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"6cae3aec0ec8a638\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"dea65f8f33ecd836\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"40306d93987fbc5b\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"926e4cec30553c27\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"af44c1d79d49f04f\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"2ff0a5667b29a60e\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"024707dbb68849d8\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"cf6474191074ba68\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"d45539bd15d3ad39\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"03615cf64996e2b9\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"37c244223c530cd9\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"3dc2b8c31676a477\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"495a1e2dcca9c5be\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"e05d1407532fc6a3\",\"/knowledge-medium/src/plugins/alias/index.js\":\"f2572272eb31b05a\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"cbd96a94a6c1fab6\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"16d0eec001cab9f9\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"3ba6cf7954a847ee\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"21f098ad69ddd8d7\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"689152e3954a7fcb\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"e7387f6b8d47d7e1\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"9aa19afd8bd25fa2\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"0bc7f7680cd7a3d4\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"3f9364907e0df5dd\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"58c0d365710f50d0\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"6f364b26662c5a65\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"e442bb35d260ed7e\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"ed3fef61f2d12e59\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"b0af6579c3d00faa\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"047b195c8b509b1e\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"1b7aeaed2592b423\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"8bb8bd34f35d870b\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"a271871f020878b2\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"fa669015d32d65d0\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"0184e517a4ab9921\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"69f1ac65f2692df9\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"cfc88ee3f85189de\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"133d461d5f116429\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"d24b6239546f082b\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"f05e839774d85a44\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"5159eaed5f33bf14\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"9457f2961bcaaf96\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"b10e68c84cadcaf0\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"87f404cfd764ede2\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"e26c30bdcadc7a17\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"0b97f8912e4fef69\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"1773bc1309c739b7\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"f1843cb0c8cd8a8f\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"4d896e141128c342\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"3bd752cfca27cf5f\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"9c68fce57a47b09a\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"13ac209be61ca3ce\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"53312c73087c295a\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"a20bb96aa9b71269\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"fd7ed56b1fabcf5a\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"5d6b8b0c94347860\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"9047ec8a6fd9ab81\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"fd4226daf3b4920f\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"623086aff1da037b\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"3e6957431ad76516\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"03e3cbd22fa0bd6d\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"9b559ed345e34dde\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"4017d15f05da4589\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"903136c93ff1e060\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"2e233a8bcbd3c42e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"e8732b53f6f66d20\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"df427c8cc2861b4d\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"a6307d5ddc479d96\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6cf798fa50cd581d\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"5679332ccbfef9cf\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"5a1a6713890fd1e5\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"44a377a06b2f32bc\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"02f7504c132d2f55\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"1e04dc5af6336b90\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"bea162984b078be8\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"c888bedc2a442899\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"2eb71ea7b9c0a0e3\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"032df0284024a11d\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"059991a2ab9fbf3e\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"4034ab896f20b7b2\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"6814214fe46aaa48\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"6717dc76cdab817d\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"823bddb389411c8b\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"ce958dd611c32497\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"8e830f75596e25e5\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"af3bba6515ff79af\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"7f06c4d8f288b1d2\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"23b3f965fa559fb8\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"e05407d7fa53fcf7\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"5339f6ed25545ea9\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"79342935a8f4aa73\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"fc8c430e72eabbec\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"66369787c39f1b25\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"8ee3b5c4372d8b08\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"9c51020c976ff42a\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"20d2abcdefa73899\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"aff8a20721b3b9bb\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"7ea6bc9e5a4e21df\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"77b8644802c197ff\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"c3f835cbac4b6fab\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"d5c353f09d4c7344\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"9b23ee678b81ca0c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"e593f29886ec16c7\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"63ce01d6b577dfc7\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"bbe7f123a7834d72\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"0eb155a2947e2a9c\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"2d7467460335fd38\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"0530a0c81f0dc528\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"54a6a94476b1df56\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"a2dbcba1f90ff351\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"16bbf8ccd5b4ffbf\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"b9b86a168b165a6f\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"42c42163595a10c1\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"f2cc02c6fcd952ca\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"fd99ae5c92db8281\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"9238fb3824976097\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"4aeb7b1f3c39bea9\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"31c2b34163bc7853\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"139a8c9c81bf4277\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"72953d8eca0bd475\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"9f655c48e90e8d9e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"463316f4aa1baa4e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"a27b4694ec9d9b30\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"2a6f111716716dfd\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"3658a0f093295ea2\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"4d00d7dccd406ac4\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"d6f63514c426cfdc\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"858794933facce2b\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"edbc39adb718941a\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"be725801950dc341\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"6b7e2bda0f1b6f87\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"c093b39bf868911a\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"3bcced393eb8b2a9\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"67d619be94f2620a\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"19d67b83ee2b2511\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"59485bf81de4cebb\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"db5934d1205e746c\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"c8aa5f1568d7d40d\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"7b8208c870238974\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"b13d28df1f0ee8e8\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"264619e5c18f0c51\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"e58ba661c986e687\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"522809a62010d4aa\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"18061709787b71cd\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"5deb100d598e4f11\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"677969dcc66b59a0\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"0246337d7877fbae\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"bb0d9734cc0a6ab4\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"80e02697daf64ca4\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"68368b166f57ca8c\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"073157b8e39caf37\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"a81b19e1dca108bb\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"4beed0a4221edca6\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"ca0d123796aba0e6\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"0834744a5d24c0fb\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"699acb705c216fbc\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"e05857946b49aaa7\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"8ebf92137e077da5\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"be39c9347c3c495c\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"2fb27ac9bd49ceea\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"7aeb7f5a8960c5c9\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"e398c50d24a9bffe\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"8faa28b480efbc33\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"1568bf9b823975cb\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"39acfe721889dde7\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"baa6bf9ccdb3b356\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"afd22c9b19117e4e\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"b0be18333ffbbbf6\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"92e20e4bdecc6510\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"681e0323e6b4b393\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"706f582bb0b67da3\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"9ef7c08ac3b8e320\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"25f5e2faf37abfde\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"0d886198c62ae9af\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"cb795588a1d4d9c2\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"20c21b8ea282ee60\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"1b47758a1036dfda\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"9f37a761e9b3fb1e\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"bae17fe9ee52c3aa\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"7521f130e0444b55\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"e2708791d265e6c6\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"ba1fd25a0686f9fd\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"df104051c527699c\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"716aac136743b748\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"9b008d21dde724ea\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"ac8748a75a575ca8\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"6c4b4fd984749582\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"38b760bc5ade3a5a\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"a99705482f478126\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"51d0b959505a3afd\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"205791c3e4d061c1\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"11344b0cfc1006b4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"c8b952490fb744dc\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"1abd77cf21519cf4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"13de1a05ee924c10\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"7727deb3eaa542c4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"b342f29791026da4\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"22e6400b845e9106\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"d27d98c96c0bf5a8\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"89b9ba576fa317fc\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"5c33dccb83b33efc\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"414d71a9cf7b2e6b\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"e2af596ec18ba44c\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"3c21c575572d4653\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"feb1c2a4d2797478\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"f4dcfd7bce0960f3\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"00989d051a532eb8\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"677875ea14a5ecac\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"142a94626c0128b7\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"714e825b8b57ad72\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"8c12caab8ce83a69\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"54120e8202f33ae6\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"29e952aaaee321b6\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"f2ce6bff545d120e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"9bcf5b074f536423\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"c65c27b59fa6b994\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"780fbe737b10cea5\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"09b84d456447ff1c\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"fce3be06658d8131\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"bd122b6aa8f35d76\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"3013dc37bb36c83f\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"d8daa0e25b5a4bde\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"f35d2d83bae8d1d8\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"b84a08659347892e\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"8e0d5ddbc9520a21\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"373f6c94ad8eca60\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"0d6e55e4cf225d49\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"bbecf4a5ea3f0dec\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"7350980718a8a66a\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"312e90913f9453db\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"c2d9a2a169ec19ee\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"158bdcfa79c85604\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"739c4030a28aacd2\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"518830e2cd812d9c\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"7e1f53a6867aa0f7\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"0104dfac5a55bb79\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"0b27819427bead91\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"007a8ef5cb25b5eb\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"2eda87ee10662370\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"8e1040870648de36\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"7830bc31f4a0e888\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"06faa713ec9207f2\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"71b6e0350d661d02\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"6d01ecc004a06742\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"57042022b66d63d8\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"65394d72e2e5f2e6\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"9541c3bc01d92138\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"b0d50ced6de0c513\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"eda93de249c5fd2f\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"218c7d1bff352e96\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"e7725ff037f7b6d5\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"973472d1d60e8309\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"d7409b7404cda2f2\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"cde86332dc31b0b0\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"9bbeee68b47a8248\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"4eb2816a3addb33a\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"e3147d0c69891a31\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"452f0357e0ca0401\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"c5529c156e8ca329\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"d2d8abc38cb6908d\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"01b21232e65288e7\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"e0e0302d05736370\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"34271c03ac35740b\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"863b5b6a40082f01\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"521853c7fb34f62b\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"1f27fdcfea922ca8\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"706f2b8274e7e7a7\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"931c590da4f21801\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6155f559dc4428fc\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"9a8c01d3d6086ae3\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"3d2828b06ffa2dbd\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"617cd8382c302336\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"ebff70ef459a4086\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"0a8b4d5e8d516689\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"824f9fd843595822\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"7a8cc31aff50b91b\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"7075da1b6f9cc90f\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"a484fa0cd95b99cf\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"edccd61bd64005cb\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"32699174d2442569\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"1e54d43900f554fd\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"d2d0c4db37cda98a\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"6e4af7d191327d21\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"9e9cd8fa75c3a863\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"631254c13c1ec9cb\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"b3116179ccca670d\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"5e15b67e1156e7b4\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"0c580d00e2f63cbe\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"183789ff614a7767\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"df779b418b5213db\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"debe63102028a94c\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"9b5763921df6fc16\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"6a3f015db5f49ce4\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"6a635ba71e14b42c\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"e0c1102d733ec5f9\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"8c04a9a084a2a12b\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"d785a612e59471a9\",\"/knowledge-medium/src/plugins/geo/index.js\":\"9fa092c8dc5fdc1c\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"d616114eddc20e4a\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"402eb9eda124435a\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"d024cbab660d2c32\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"9fcd6fdfcafb01d4\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"d2a67ca81f8892b1\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"1cab50e348430d91\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"cd34b3c352f6a0e4\",\"/knowledge-medium/src/plugins/geo/query.js\":\"f056ca68c39ef4a5\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"442d89dd95ecc1bb\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"fdbfd07caf517979\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"d943d463719b32f1\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"8e096dbf894fac58\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"88a0ec4c12ca7a4b\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"ea6ed2fd4c63a091\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"80368d5aafdd7bb7\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"6af2c185f4a26728\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"9401562040d32749\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"76e844a92fdc67a9\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a1d2811690236503\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"796ba5bfbc5654af\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"3a6cb98956bb5f96\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"d9a064a28383bdd1\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"0c011d226812df66\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"c37b68b7fdceb281\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"af2ea39698e7c277\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"8c3a04a79ccdfff8\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"f2e30b23e721ef29\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"de48d9388d67a7c9\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"b9575b4aaa8443cb\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"46f335f46be9f5b6\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"12288ae49509c22a\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"a85713051eb7696b\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"cb402f2674eb037d\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"9aad0b0a80211843\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"4d9d77c3837df0ef\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"0f9a70588ea6b4f3\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"7650d58a480a79cf\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"1656d4fe4885252d\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"f8b0be4f4101d639\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"b11ee88812dec335\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"3c5103f57af8a187\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"24b6a45ef5076fc1\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"c3d622e14194efea\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"0c463d1c90c941d0\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"53d6ac32f377e42a\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"54136e0d34e0e733\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"8f1ac79ed619a3f0\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"8a59e6de1403eb5f\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"c4cc2f48b772b507\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"9232478ff0541878\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"58039e870722ba6c\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"5d23c966b3c3c3e9\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"f459539adddfa191\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"76d932af05addecd\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"22e560f3916e1d5a\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"258888c887e7eee0\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"e2b03c9bcc85838a\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"84be090c174c7d89\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"b93a8de94ac80cbe\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"d83818aa916cb3ec\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"366930beae4533a9\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"bb8c0349c98e638b\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"23db78600dd98efb\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"9a1d34fa1bdcd5a1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"2482c682888ddec9\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"7224ff790b9cb40f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"3fcb3433b1736e35\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"60e05ffbd241d6b0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"f1ded0102d7d57de\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"0b134afe8389f1c5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b5caecbe7ce0c5f3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a0ae82d26d80d4f3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"cb77304c59c0cf67\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"b1e3a6ad84277274\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"da73d0b558538ded\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"8d3aab1fa716d786\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"b6797350ce88d38c\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f991d4fdd2a0d4d9\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"92b155dc4a597acf\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"4b7dff7835fd66f5\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"6767ac9bc271807c\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"36e24aa7ae9c3c56\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"a230eeb1cc201f58\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"12a9fc2044dfa7aa\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"5d82a4e5fc3886e3\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"4f51485c3fe91352\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"0cf00a0f249f43f7\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"2414cdd296461f65\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"0e9725041bef9b94\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"c4b0a2a5742c3f43\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"b88e278f288d2840\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"f57452eb89414282\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"078a502a12c6a8a3\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"f43e10e5617bab2c\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"ef35a783785ced04\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"f07d39944bbf81d3\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"6b954d7b0d4f592d\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"2e462dab2a6c2186\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"97783cce417de4e4\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"b104b05621d26ee2\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"e08c5b01faf63b46\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"57ec096b84cff8e2\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"6773c14b1178c10d\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"9af4425e5961cb0f\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"3f12fe73a32a5baa\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"5e3602164e6884ad\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"24826b20a896fd9c\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"45057fcb8db24658\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"38855266189ce2dc\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"633bf5cd880bafa0\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"00febf4382221d42\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"4463510f92d4e9ce\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"67f6a0efebdd3954\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"5ff6a4f19130f97b\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"4fcb524a843b4351\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"17c485920b32a1cf\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"c81cdc7627ad7c76\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"8fdbd12f42ed31d5\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"df4947cf7f631467\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"da5f8dd256e07d6a\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"33bc4c6315b77e82\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"423aca4d6b2e8d91\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f4c79f427244b694\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"d71ad5f53c5639ef\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"fccb096d8e6ac888\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ff07f0d26d2c7a76\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"12f4af6539ff2473\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"a8f4aa21ae47a094\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"24701a5fc86740e2\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"6b018d1c0210f20f\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"f848b1c5c5e70e9b\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"cf954ea84d77ce3f\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"54c19be49af1335d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"2f1a7a977f721617\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"18fb566caa31894c\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"843bbb738688386e\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"01510b8347289bcf\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"b103ce0e2be3aeca\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"dc379aeb44804047\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"82ff293581e6c219\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"d6a862af11b9cb0f\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"9b73125bf09926ac\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"d891488d6011e0c6\",\"/knowledge-medium/src/plugins/recents/index.js\":\"0e487d099479fbfb\",\"/knowledge-medium/src/plugins/recents/target.js\":\"816a7679eb805ee3\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"b92d6cb292b9c44a\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"37bdf699925214c9\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"294a05555875dc11\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"232d0ac75a4d8c34\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"d357699c3c057fb1\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"1f971d13fb3d571e\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"bece24ba02d03d2a\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"dbdc38660a6d8496\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"ea4f9cbad4357e5d\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"5ad596f376a6dc51\",\"/knowledge-medium/src/plugins/references/index.js\":\"64aeb2f1ed721014\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"d2399e4171cee605\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"aeaaad7f747d8d9c\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"a6575a8ed9b5873f\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"aff03246df6f31a9\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"e5fb47f5c1fc8157\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"555917e27ba37cf1\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"bb8ab88510e7f400\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"82d80ef3cd41de1e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"4604c8bd2fc6a29c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"6f00c6073f347140\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"69f16370827a9576\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"26c793b61658c557\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"d32aa8c847717989\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"9c04898649cd9bb6\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"f8255e9c1eed03cf\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"dced251e360ebafe\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"00fe557c55716434\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"2f4fe465d2e0937f\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"198ca4156ff33f58\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"0859370e62b3fc30\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"4493d72e90f88f6a\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"19bdf79fff4057e3\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"3ef48a694e68bd9d\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"408b04f4838a228e\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"5e8adfe4c955449b\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"39ea9ad901d4acf5\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"ea1dc1023aa1259a\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"9aa1226f0206e5bb\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"e4162113b76e0931\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"1decf73b72840554\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"81ca21d34bc02f01\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"c1707f24daefa0ff\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"48b01fb0fb89d299\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"60683d1691434285\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"cef9571d86ffed08\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"f10f31b804ac30ae\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"3a4a6f204233b45a\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"042d0419f54ae40f\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"2d4f46fe0e905a42\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"7ccb4ffc0a177266\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"0a4f05b5ba2073af\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"2b568d51d23998ff\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"c681de7e339be37c\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"16f5ed95a8af636f\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"c46d410bf730fbf2\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"5cd600f71a12db2e\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"1b3e8b2113a7f8c0\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"da2f3231cc4b8c98\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"2250dbabf092df3b\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"0416642d3a528d19\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"628e99c9cdbea312\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c849e72b421a3ceb\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"af056921078f23d7\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"d9b7a90e73859cd8\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"fac4b129c6c85d25\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"7c7f71ade9d5327b\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"8a579521859781d6\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"41983fe05992c80a\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"64642c2f86b6f36b\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a4d1e7db5ba25b6c\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"e4b38a290d45754e\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"5c1936f3ab1a8066\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"1d9de6cf421293aa\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"6f5bd00be9b7dbf4\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"07fd79c848de8f21\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"2e91be1371d45e13\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"cb3ea06e0e76f867\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"197cbe094d55d4e5\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"094a26ccea052e86\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"457be109e4ea796f\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"639e7742f0680a1d\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"c86db24179db7866\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"1fb1a3887dd8bdd8\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8700e51bb7eda0f4\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"d0c7e82fc065a4eb\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"b7b386247af477c9\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"fc5614da0a6df3e0\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"bae6ff66766586f3\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"436ff6c23391dbbd\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"d64dd6f6afefc097\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"fb706ed34da9fdfe\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"159fa6803a4bcfcc\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"f9c5513e467aac12\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"3c14b11c9a048234\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"6b8645ccc327b79f\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"2a6c855d71a272b0\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"c6e5a3e7a85f7413\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"6de158780797fa86\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"7e157b124f6a6640\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"74c7df3f979b9d7e\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"b2373e0a2972209c\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"6d2b5a2d1580f3aa\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"83e26f002dec5dde\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"3cf32a27ac437b5d\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"42c1f2cc240e8df2\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"250d597f585e301c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"56f9a3c96da2704c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"96232e62fbd608c1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"4eb1d416c7e9601d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"cf5032f0d8ced92b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"be8eafc518f50866\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"da48f4e767bd1bb5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"53ea447dd2f71890\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"6367c08b0d6a4f35\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"bd8b8497b3226b0e\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"dad155f255026e0b\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"b4453191838639c2\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"91dff7413d75b533\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"f6a68e1e38a7cf8d\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"2f91bc15d0e59e7d\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"d1bf3cd26660d3b9\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"5d9972f4b64f1dbc\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"7ebe968fd0ef5638\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"496e66118e9f1669\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"bf785710006e4a9e\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"8d2308ab5f57b48f\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"141f0656ea880362\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"761bf61011ee8740\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"c3e70b64a0cb2028\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"b7105d5c24c0c4c7\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"37bc3cce42873cc1\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"db0a2bdce66f71b2\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"35cbfd74f6daa0fb\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"a053db04d5b69b15\",\"/knowledge-medium/src/plugins/tables/index.js\":\"d6d0f2b5ed85d27c\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"b9fcca6f4e4d259b\",\"/knowledge-medium/src/plugins/tables/model.js\":\"0f5060156f45ad16\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"b594e07aac07a852\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"f9c7a9b893e91615\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"ed7d9236b50a9a55\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"3342925c77559ef0\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"1b5fbfcb21cb6898\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"79d52cc0e472ed0d\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"032694b0815bdb66\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"9a057302a04fc637\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"7583d0fab525a326\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"154d313492cf7f9d\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"9e164d6ca039e49e\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"9cc24e2e3f81d40c\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"36d65c2539929de2\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"3ee206e52e256767\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"a2d89bf3dc7f5b50\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"273c61e9406854f0\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"0267b389f44fccc2\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"ad8d55bc7f3328c2\",\"/knowledge-medium/src/plugins/todo/index.js\":\"2e69ce4b96e10a18\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"a52fe65ae13e4f1a\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"3be1309d6d29b973\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"69abef97e9ffa181\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"b7b6a1e05f32a5af\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"432116594c4cf6e3\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"8120da11d74f7c86\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"f6b19d6669ce9002\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"ec84a8667e648c0d\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"c74b5ebbb42e01eb\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"4f393a5161842c0d\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"536998c4426be7e9\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"75e2b5f01aa932d0\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"32c378da5eafcee4\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"32a7edc3b58c6e0b\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"6042bb65318b8837\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"c3a80f5f0fb77c2c\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"07642b508626a720\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"a35f0774ac5de775\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"5813c7f9440d52a4\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"f509284b8c80266a\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"833dcce5ce3e6f7a\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"141c074b4c7e9a71\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"44b227f7ffda927c\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"1c4b415c51826a46\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"19c0819ab2a9e952\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"cafcba34d91c4014\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"2b2642e19f247788\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"e04d8ce5ae4db6f2\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"916611e9f0d6c194\",\"/knowledge-medium/src/registerServiceWorker.js\":\"32d06e9f16909593\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"54e8077e5b221582\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"2604d31bef52e249\",\"/knowledge-medium/src/services/authStorage.js\":\"0a2dc58778c298fd\",\"/knowledge-medium/src/services/powersync.js\":\"d7329186bc58c13e\",\"/knowledge-medium/src/services/supabase.js\":\"7ea7a133fab82b19\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"d07767e043cfde34\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"d5bccce1114556ca\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"c5106f29737a1e3d\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"0de5301475085d24\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"317122453539c977\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"495c5a66af1311c6\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"64c01e18c116c3d3\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"ba706730b8723c83\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"4f3018dd20790e19\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"643583607546fce7\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"71f2a5d60b166588\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"5c5e9213d27ad577\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"412d198edff20185\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"0914e4da13624d2d\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"b374c21442855394\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"ccda072db9ef8e2e\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"941a854c09b7dce6\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"c6272a5261ab1fbc\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"7f492be1866678d8\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"3a3199d27753ca1e\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"daa2e0783203f466\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"b9aaf9dab0c8154c\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"114a55067ba5b6ba\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"05f669c8304ac48f\",\"/knowledge-medium/src/shortcuts/types.js\":\"f99f48e2570a17ee\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"899066a05a1c933e\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"e095c5899fd8d36c\",\"/knowledge-medium/src/shortcuts/utils.js\":\"91da991c545d661e\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"36afcfa1a6e35aba\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"d2a1586c5318e421\",\"/knowledge-medium/src/sync/byteTransform.js\":\"5298d873755337a7\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"d3e6d9993298f3a1\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"cd187b0c5fd33421\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"f79021935eb5df3f\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"56d6df756ae6c856\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"588eae0053be9d53\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"94cb8a7a0041d43e\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"230adbf3a1798d9c\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"2e9b4251a004b5ba\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"5d8454389480d1bd\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"ef2b1d2d789ac4fd\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"2e357cc601cbfddd\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"658f68ca4e91c64e\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"5d6fda8c9b900dd4\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"8bf99834c416fc52\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"d6370a085f95966a\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"20744f765b0b7206\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"f85e52da25e6b77b\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"28e31ebb5a8d9c24\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"56e4f8daff9ce647\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"23ec2799d079a6e5\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"9ff4f1c02898fc66\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"b45d09393dc964d7\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"4af880cfc30f09ef\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"e48a5c7787b3553d\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"60136657fd5ef1b7\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"8f20629a9b991de8\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"40c210572986b4db\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"96907b3a9dece7a4\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"5be1542d8d869bd4\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"44facdaa4d6ec633\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"c9efb0c012f5997e\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"072af2a865f2e241\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"135930ba214d4faa\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"b5bc583a5b047212\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"139dfcdacd7b9672\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"7ffc03b21cd7cf00\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"0616574b2487053c\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"f55684f7a6f07ac1\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"dd723632603c94e2\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"689b19df046b89fb\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"75cc50619ff63b5e\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"40d884c1dafbcbf0\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"bf9a2c24fead0e66\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"63b311826271c127\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"bf2a3d910e0eb2cf\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"5115f09a16bde15f\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"c9b97613f5334438\",\"/knowledge-medium/src/sync/transform.js\":\"2b3b3005d8c37d6c\",\"/knowledge-medium/src/themeBootDefaults.js\":\"38ad4d1b688948c0\",\"/knowledge-medium/src/types.js\":\"64abd209adcffff7\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"e56920e4628ffe37\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"b7650edbcbc4a22d\",\"/knowledge-medium/src/utils/array.js\":\"4a4752b4cb050378\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"347b35a592a19b76\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"9e465c77738b5b3f\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"b634ec7c084eb896\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"c3b07d5f6db27792\",\"/knowledge-medium/src/utils/callbackSet.js\":\"72adc00a536ebf57\",\"/knowledge-medium/src/utils/clientId.js\":\"c12269690d3f575c\",\"/knowledge-medium/src/utils/codemirror.js\":\"630b939b6a4b87a4\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e0fc54c044f46f87\",\"/knowledge-medium/src/utils/copy.js\":\"fa1261af906c85c7\",\"/knowledge-medium/src/utils/crc32.js\":\"bcc4c8ddeafd2b6e\",\"/knowledge-medium/src/utils/dailyPage.js\":\"605870774811dc05\",\"/knowledge-medium/src/utils/dbForensics.js\":\"74f66e4d7a3ff5cf\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"3705c0afcfc735f0\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"1d9c8ae04f6296dc\",\"/knowledge-medium/src/utils/dialogs.js\":\"5120fb3f61fd610f\",\"/knowledge-medium/src/utils/dom.js\":\"32130478d8df9778\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"aae04f52d9095cef\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"7f78bc9445ba36ed\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"3e96981b48e1b680\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"3a4e39f70e8dcd15\",\"/knowledge-medium/src/utils/flipSlide.js\":\"eab05d8308ddd577\",\"/knowledge-medium/src/utils/fnv1a.js\":\"4a8629268965f1a8\",\"/knowledge-medium/src/utils/formatBytes.js\":\"b00e5834803967f7\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"36ba4a852edb920e\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"3276b68e0ec008f6\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"bef18b8a829e2364\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"34443c7a1fb9c772\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"e15e8cb5504479d1\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"09fa842c3ea5d027\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"0f8318dcbc87dd60\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"e65f3fa0729a1744\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"f3cc508ef4c79268\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"66c4031a34895c11\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"2cea44d1c538272a\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"2188df4f3c1ae819\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"2a02aa25876f8337\",\"/knowledge-medium/src/utils/markdownParser.js\":\"4a53569867b2fa53\",\"/knowledge-medium/src/utils/memoize.js\":\"4581fde04632a7e8\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"30fc60b459832c9e\",\"/knowledge-medium/src/utils/nameList.js\":\"28675fa48e1e03e6\",\"/knowledge-medium/src/utils/navigation.js\":\"8451d6d96767237f\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"014fac9e6514c668\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"8fb7814097a19b3a\",\"/knowledge-medium/src/utils/panelClearance.js\":\"85e40c9f716c7d0c\",\"/knowledge-medium/src/utils/panelHistory.js\":\"b39432020f9f6d1e\",\"/knowledge-medium/src/utils/panelLanes.js\":\"fd33575cef0d8146\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"a4ae2b4a94dde8cd\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"8e12c439bea78dea\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"cc7dd8428e063839\",\"/knowledge-medium/src/utils/platform.js\":\"83a19adde5d573bb\",\"/knowledge-medium/src/utils/pluralize.js\":\"812050795f3b05f7\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"0e8aa279578ce936\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"f53e5e4717a2fb23\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"cbb5abe50b9d3b7b\",\"/knowledge-medium/src/utils/react.js\":\"9b375cbef57d15db\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"b879a59dc3d8407a\",\"/knowledge-medium/src/utils/relativeDate.js\":\"31f21c9605258dcd\",\"/knowledge-medium/src/utils/relativeTime.js\":\"668ee27a552faa71\",\"/knowledge-medium/src/utils/renderScope.js\":\"6d7ded9ce5524f30\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"8cede62c8534dce9\",\"/knowledge-medium/src/utils/routing.js\":\"a21745b6dd7a3cc9\",\"/knowledge-medium/src/utils/safeMode.js\":\"9fc2234ce691f027\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"004e574a1dfd2fde\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"75c5461252e83061\",\"/knowledge-medium/src/utils/selection.js\":\"3df55c1a02c7356f\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"a320811a5122f506\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"01785e142d116d55\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"56dd7213304b54ca\",\"/knowledge-medium/src/utils/state.js\":\"958258963f476d7e\",\"/knowledge-medium/src/utils/string.js\":\"6a8ee12b8a0e8429\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"6775ddb777bf574d\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"839706e8f0dc2333\",\"/knowledge-medium/src/utils/toast.js\":\"60d502b94d69b11c\",\"/knowledge-medium/src/utils/toggleStore.js\":\"5ee2c082c08f6f72\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"2f2c4430cbbfa293\",\"/knowledge-medium/src/utils/userActivity.js\":\"f87177fe9c73d5c9\",\"/knowledge-medium/src/utils/viewTransition.js\":\"59769628e6926304\",\"/knowledge-medium/src/utils/viewport.js\":\"33b336b94846db40\",\"/knowledge-medium/src/utils/webLock.js\":\"b00fde1a7cdcb4f1\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"374460e59346e53e\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"26bfbd508f117231\",\"/knowledge-medium/src/utils/zipArchive.js\":\"f27fa0e8d2fdf6e2\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"3f970b07169c5027\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"8a4b0b0603f3c561\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"704f58e576fb0d87\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"0809d78b2fa99c89\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"8ce1111d07f1a359\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"147bdeb9ed934f3a\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"7e62385c04453bc4\",\"/knowledge-medium/src/vendor/react-dom.js\":\"ed32ce5e0892188a\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"ea10e1253d0b6dc1\",\"/knowledge-medium/src/vendor/react.js\":\"ac1fee9ab6960a2e\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

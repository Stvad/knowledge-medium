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
		buildId: "763793ab6065-d2961251",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"cdc874fc16af0904\",\"/knowledge-medium/index.html\":\"cdc874fc16af0904\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-B38jZblu.js\":\"5fcd7f9d90e186b3\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"f876ed224babf624\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-7qvyO2rO.js\":\"52e180165572b7a9\",\"/knowledge-medium/chunks/FacadeVFS-BV8MqAaB.js\":\"351f6f693e7f4e2b\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DD7Y1d96.js\":\"f4a005eb9760423e\",\"/knowledge-medium/chunks/MemoryVFS-5yg7MFa7.js\":\"52f3979d2531f96d\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Bk2jcQjc.js\":\"6bbf810eddda0d9e\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CtXss1rq.js\":\"a32ad98924ae94f7\",\"/knowledge-medium/chunks/Preview-CvFslUrf.js\":\"6994179da3a71ed7\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-Cw46JAiB.js\":\"23b5c0ace766b58f\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-BSfzqihB.js\":\"c1dadccb01a232a9\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-ChwkTtlg.js\":\"919212bccee2d804\",\"/knowledge-medium/chunks/freezeExtensionImports-DZH7uO3g.js\":\"6875df296089f238\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BK_b7n6r.js\":\"9bed8b8addd52c9b\",\"/knowledge-medium/chunks/react-C8xSUXNA.js\":\"d3dacfe246b3bd09\",\"/knowledge-medium/chunks/react-CMfHVZ7x.js\":\"adcec71c530b606f\",\"/knowledge-medium/chunks/react-CWCG-EDp.js\":\"00126ba2f297ecdc\",\"/knowledge-medium/chunks/react-CXUvNn1W.js\":\"b82567e872f1092a\",\"/knowledge-medium/chunks/react-CrMmN-cb.js\":\"e774546d56aded8c\",\"/knowledge-medium/chunks/react-DtSIrDF6.js\":\"f6a8aa9703790249\",\"/knowledge-medium/chunks/react-KmhasX9R.js\":\"7f60031ba1788cb2\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BszyLZA4.js\":\"961430254ff20f76\",\"/knowledge-medium/chunks/react-dom-server.browser.production-cyRRRKPl.js\":\"b2f220c51a207603\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BGds6Jae.js\":\"35a4cd44a5e0a9fb\",\"/knowledge-medium/chunks/server.browser-Bak_6unx.js\":\"926a98d88125b14b\",\"/knowledge-medium/chunks/textarea-BrZ4WNbX.js\":\"995811d523646daf\",\"/knowledge-medium/chunks/ui-CnP9QaKw.js\":\"8e469a2adfbf51ea\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"8f790725f20c33eb\",\"/knowledge-medium/src/appUpdate.js\":\"ed5f0a217421bd68\",\"/knowledge-medium/src/appVersion.js\":\"85ab61560e3a94dd\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"76b0e68f02b80d60\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"f7742b5e1535dc9d\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"bbd7cb50cfa0c7dd\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"ab88e006cc227105\",\"/knowledge-medium/src/components/BlockComponent.js\":\"e503a68c47931dd8\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"c05ca066dbacb674\",\"/knowledge-medium/src/components/BlockEditor.js\":\"78792211c30ba76c\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"9cd339ad3339faec\",\"/knowledge-medium/src/components/BlockProperties.js\":\"c657bc68e733ad18\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"cafdeba7f6802d45\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"1577d529175ebfb1\",\"/knowledge-medium/src/components/DividerHandle.js\":\"78f42e1d4de060ad\",\"/knowledge-medium/src/components/DraftEditor.js\":\"b025f3cd10322596\",\"/knowledge-medium/src/components/GutterPill.js\":\"52a3dbd7e3c32aa0\",\"/knowledge-medium/src/components/Header.js\":\"fedd237f4d68feeb\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"60c3d51d8dcd129f\",\"/knowledge-medium/src/components/Login.js\":\"fd1b63c3fc8b00fa\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"a5d1152724c58b7d\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"6acaf27d0866a226\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"2a2f2a187dd1f1e1\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"96050ef96053588c\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"e1e88b968c806ca9\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"48ce09df4a0750c2\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"29b1cab7d07b575c\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"8bbebfeda5199bd9\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"90c8d686e86bce7a\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"20ceaddd0c914bf2\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"d8c56ad5cc51e5eb\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"823b460298da4ed7\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"d314b2f106c5f8b4\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"8b020671d33768d8\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"63d6f11fbce24e30\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"e7ad123989bda31c\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"993f639c3517e9e3\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"f76ed7c59065f71b\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"7f6a180e6b8520f9\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"ba9cef864cfffd59\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"cee5ab74e2b5be1a\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"b0515588c6b7780a\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"52f333697879253e\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"5ccc6f76b4599dd8\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"3f844c069cd2478c\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"c3273f6d0a381832\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"47b05210eabe87b5\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"d5208d1d887f2807\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"5f9c8ed9af766a3f\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"0a71aab67591352a\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"39ca2bf9b1d7b725\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"9d634bfb07f123c4\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"3c1b646c0b15e326\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"35444d528eb9946e\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"f79a9d1a9c740a80\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"e549e6fa6fa07555\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"b1ee61e375fec31d\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"666274f783d9fb88\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"3e1acafaffba70b8\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"f1e7ffe26a390330\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"3d82bdf4a31c025b\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"223de94bec3b69df\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"4b206193285a9ee7\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"ffd439b211a02338\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"b245ff32b9ff6db8\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"f6138b105f7304e8\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"efe51664ed753139\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"6d499116ef83011c\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"4a30b27ee1d43caa\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"3fecd7ffaddc0eee\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"60d87acec73cb5e3\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"d6e3280f1264d2ad\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"d8fd90ee99a07e72\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"ce7d107eb790dcf1\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"160f4e5cd7661a2f\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"645260f91eaad9c2\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"3a76f4169c9e6ff0\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"f41201635899ec4b\",\"/knowledge-medium/src/components/ui/button.js\":\"0bb6e2165d117be8\",\"/knowledge-medium/src/components/ui/card.js\":\"284a41c67213de73\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"f775a5353f7d2f87\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"83f50dd8330116a6\",\"/knowledge-medium/src/components/ui/command.js\":\"5860c3bd8a69e3b9\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"ed32477f2ff9d7c9\",\"/knowledge-medium/src/components/ui/dialog.js\":\"e157922e21dbb51a\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"46a66f822ad75924\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"84ade7ad52d1383d\",\"/knowledge-medium/src/components/ui/index.js\":\"ef141556cb5e2175\",\"/knowledge-medium/src/components/ui/input.js\":\"bba7d8c05e1edad9\",\"/knowledge-medium/src/components/ui/kbd.js\":\"608d0dc07875d9cd\",\"/knowledge-medium/src/components/ui/label.js\":\"547d6de83657eb8e\",\"/knowledge-medium/src/components/ui/textarea.js\":\"b2fc81bf1aa85a2e\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"16318f756a1a6c44\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"bf9924a39b5fe76d\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"8fccdd207da11e99\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"3dada4b4312afe8e\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"9363d925a1809e4e\",\"/knowledge-medium/src/components/util/error.js\":\"b93c298c480e7b6e\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"38507b207109d31f\",\"/knowledge-medium/src/components/util/suspense.js\":\"a6a06eda2a0eef3f\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"59b6e20b1f821061\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"b5e85d7dd0a7097f\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"6b85309f56795255\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"cecf14ab7b0e41c6\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"fc8b51cf233221d6\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"b9eceb606d6d95d7\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"0c542223790586b2\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"9d5b4defd6766d01\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"d40fd265ab00dfdb\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"307fbba67ef5f338\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"36e6216d81bf4d3a\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"db58cd543d343580\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"28f5a51c1cf1f132\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"276f53129b5c294a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"c68787129145ecf3\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"464ce7b2b8fc09c9\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"20908baada3405a4\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"a523019be6cd03ec\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"c7aba8d3734ecc0a\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"5b7ac9cc7ca07958\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"a861c1e4e6c39d99\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"e8b4f9588cee1108\",\"/knowledge-medium/src/context/block.js\":\"19b8fbf3f12b1cfd\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"cb5a46fe4b1a5798\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"cad905589cba34df\",\"/knowledge-medium/src/context/repo.js\":\"0eeed6f7c4c16d72\",\"/knowledge-medium/src/data/aliasClaim.js\":\"8cb36fffb058a37f\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"77e0f4ed13e48df7\",\"/knowledge-medium/src/data/api/blockData.js\":\"96b95f50c95bc13f\",\"/knowledge-medium/src/data/api/blockType.js\":\"ce84c5a03e04a5f5\",\"/knowledge-medium/src/data/api/changeScope.js\":\"c9db7a6ab18e14c4\",\"/knowledge-medium/src/data/api/codecs.js\":\"8ecbc88cd29b450a\",\"/knowledge-medium/src/data/api/derivedData.js\":\"3f876d1c5262e1ef\",\"/knowledge-medium/src/data/api/errors.js\":\"d5dfc9005f41ad4e\",\"/knowledge-medium/src/data/api/events.js\":\"e8b51c5d08f6c2b8\",\"/knowledge-medium/src/data/api/handle.js\":\"e21d8b65a4832256\",\"/knowledge-medium/src/data/api/index.js\":\"b5f96db3ff4813da\",\"/knowledge-medium/src/data/api/mutator.js\":\"ec6c3d69aede50d1\",\"/knowledge-medium/src/data/api/processor.js\":\"d59d5850a8c82849\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"381bf24c97488937\",\"/knowledge-medium/src/data/api/query.js\":\"eaea82eba5c36a0c\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"b9d1c693b714765f\",\"/knowledge-medium/src/data/api/schema.js\":\"e21d8b65a4832256\",\"/knowledge-medium/src/data/api/tx.js\":\"e21d8b65a4832256\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"7c0b68489f22f027\",\"/knowledge-medium/src/data/api/user.js\":\"0e4d086949fc45e1\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"74c2216b9d5fc837\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"484f0a35e527c0cf\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"3b879775c9bfd1f2\",\"/knowledge-medium/src/data/block.js\":\"f6ec287b85d753eb\",\"/knowledge-medium/src/data/blockCache.js\":\"5d24d95cb4268e5d\",\"/knowledge-medium/src/data/blockId.js\":\"3e523c4d32c2f8bd\",\"/knowledge-medium/src/data/blockLiveness.js\":\"eb8926ec4305c6b5\",\"/knowledge-medium/src/data/blockMerge.js\":\"a3f9df16d8feb827\",\"/knowledge-medium/src/data/blockSchema.js\":\"4db250871e7d7956\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"04d36bb7f030739c\",\"/knowledge-medium/src/data/blockTypes.js\":\"9be28cbf1f5bf858\",\"/knowledge-medium/src/data/childrenView.js\":\"8a14974b2a6343a6\",\"/knowledge-medium/src/data/clientContext.js\":\"fbfed6a84c25386d\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"e3fd299e7a0d6734\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"116bc08d7a2eeb4e\",\"/knowledge-medium/src/data/derivedIds.js\":\"34b0901c00a80cd9\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"d99574aa80d435ea\",\"/knowledge-medium/src/data/facetBridge.js\":\"1b5bd5a88881e812\",\"/knowledge-medium/src/data/facets.js\":\"ee99c6c38a279931\",\"/knowledge-medium/src/data/globalState.js\":\"0a8650d49e064627\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"7f73b43a4556c4b0\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"97321c65d427ea90\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"d0104408241c7bcc\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"62ec8ae3f5d576da\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"88eccedd47a37b14\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"0b5d4b359c39aabb\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"42fb8aa521138371\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"952cf83d03d12cde\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"d7b3680d5430155b\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"cf10ccad1e45213f\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"d9c0130b8e9bf878\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"f816515ea6869d1f\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"154c85a9613b345b\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"cfd1e9fd3005ee9a\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"b8ecebc0f40dc995\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"1822c95e21c7d809\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"4ada8002afcbb058\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"dab283e470cc0897\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"17816cc3e6b6bc4f\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"d4cc4e040d83997a\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"ec270f95c03b46a4\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"017a57ff3c17882b\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"9537bf49e34bfe3a\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"deaed8fa85c8e1a5\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"6123daee73f265b7\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"e0107b9c0fc0965b\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"aedcf807c97d112b\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"e19b007e0e1d4e7e\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"1947d2b99990fed8\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"b4c177b64370465c\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"7481d1ff554e7bea\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"3ab71a26a2556b21\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"d685c7a6e6d65404\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"fc87c7ccf5485760\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"0e2c888090e1285c\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"08e902ee0b812779\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"5732683611507f9c\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"f236b72aece10e21\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"df67223efa1abd50\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"2ec62a1885c96f4f\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"826e2ffba291b50c\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"d94bac2e4c1aaf79\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"c356279783eb6080\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"0d4a09788518edac\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"5c4dd3a10a4107a0\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"d0f5f4de21bf7b2a\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"f187b8dba8d76322\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"5fb5b86f6dac5448\",\"/knowledge-medium/src/data/invalidation.js\":\"5110c279f990cee5\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"a7d6b30f13d1a06b\",\"/knowledge-medium/src/data/kernelPage.js\":\"ee74c95ece1fc4b5\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"5a24a501f2dfaef2\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"b845d9e1acff5e60\",\"/knowledge-medium/src/data/localDbStorage.js\":\"f9750044a912be55\",\"/knowledge-medium/src/data/localDbVfs.js\":\"b1c2ae19c99bb0ae\",\"/knowledge-medium/src/data/localSchema.js\":\"b413a4e5069d9878\",\"/knowledge-medium/src/data/maintenance.js\":\"116e64cbf575d421\",\"/knowledge-medium/src/data/mergeProperties.js\":\"b8e881b8fe8d702d\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"3ce79ffbfb68be49\",\"/knowledge-medium/src/data/migrationsPage.js\":\"bdf43d20ef994084\",\"/knowledge-medium/src/data/mutators.js\":\"42f73af4fd8b2475\",\"/knowledge-medium/src/data/orderKey.js\":\"b045c671f1d47888\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"41694a196831a242\",\"/knowledge-medium/src/data/outlineSurface.js\":\"125a8de7b3b6779a\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"594bb7c4b892606a\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"faf7e4c70d0c1c23\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"33173b8cdecf45e5\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"4323a3a6503c8b72\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"83c87a5ec53d1331\",\"/knowledge-medium/src/data/properties.js\":\"ff23b504090e6dd8\",\"/knowledge-medium/src/data/propertiesPage.js\":\"f4b2b648168b8799\",\"/knowledge-medium/src/data/propertyChildren.js\":\"28788ee06e1cbb9f\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"674b65ff94df05a1\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"ce7ae1ec6fe23489\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"8289524ef53f3925\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"38d9455f1009457d\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"22854b31810906c0\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"fbc078ab9d4310f9\",\"/knowledge-medium/src/data/propertySeeds.js\":\"1cd6a56dcbec9bc8\",\"/knowledge-medium/src/data/recentsPage.js\":\"5d8448ef3f02dac6\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"fc6a4ed599776fa2\",\"/knowledge-medium/src/data/referenceBlock.js\":\"bd07d43c122dcccc\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"c105db2548a7f236\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"1d09d842f7b4e773\",\"/knowledge-medium/src/data/repo.js\":\"5c73e7c28dcd4b45\",\"/knowledge-medium/src/data/repoProvider.js\":\"b19e55675a46b343\",\"/knowledge-medium/src/data/rowProperty.js\":\"2b37924dcaadbf65\",\"/knowledge-medium/src/data/searchFilter.js\":\"1e4abc1c675c0743\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"2207d1965df7d2fd\",\"/knowledge-medium/src/data/stateBlocks.js\":\"d693afab38d8524b\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"1afae7d538c5bb16\",\"/knowledge-medium/src/data/structuralInsert.js\":\"73044a8e1367ec9f\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"fb068bb623a0132d\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"d9fb492bf2bddcd4\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"b091d7ba7ed55a64\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"ac1bdf7f260d3d4c\",\"/knowledge-medium/src/data/targets.js\":\"98fd9eabac99eb3a\",\"/knowledge-medium/src/data/typeColors.js\":\"7cd3980ffd3bc80c\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"9d47b32be7f8ae63\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"63f3a351ccb57bbf\",\"/knowledge-medium/src/data/typeExtraction.js\":\"97230b2590391c16\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"55764ed633ae1881\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"3ab9e00030e84adc\",\"/knowledge-medium/src/data/typeSeeds.js\":\"c9aba94c81db505d\",\"/knowledge-medium/src/data/typeTagger.js\":\"cba37bc962f17c0a\",\"/knowledge-medium/src/data/typedRecords.js\":\"52df776f9bf6cd7c\",\"/knowledge-medium/src/data/typesPage.js\":\"fa4806ef24a9725b\",\"/knowledge-medium/src/data/userPrefs.js\":\"8638f7ababd464a2\",\"/knowledge-medium/src/data/userSchemasService.js\":\"8606c4dfc74fe4d1\",\"/knowledge-medium/src/data/userTypesService.js\":\"a64d14db863817d4\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"d4eb4f08d005cb6b\",\"/knowledge-medium/src/data/visibleChildren.js\":\"50830bdd48e3387a\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"7e38364df810ccf3\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"6f3d91ccbf3d8e52\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"cead89f6266b7f68\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"8161062fb9eb02fc\",\"/knowledge-medium/src/data/workspaces.js\":\"8da0234b3fe8d97b\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"ab43b614cf875436\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"8a59194b2f479ab3\",\"/knowledge-medium/src/editor/atTrigger.js\":\"057f864a19e486ad\",\"/knowledge-medium/src/editor/autocomplete.js\":\"f0dd153cc303f22d\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"089036d87b85d753\",\"/knowledge-medium/src/editor/contentFlush.js\":\"d630b63b8c1615bb\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"01820089b4bdf541\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"1ef2dbd0221c46ff\",\"/knowledge-medium/src/editor/insertImage.js\":\"cbbff13fea6ad886\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"78caec56d90f3cc0\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"f36a829e99c20291\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"6be00aabe8e01e56\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"3ff3dffcefbc6d1d\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"b432cadb847a2b27\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"e334d0246119a1bd\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"bf0da01e57e4cb93\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"c7a4ddbd4a40b34f\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"4c8872d6c9683b2e\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"5593044870cb4608\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"2b844eb0c552191d\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"0909d9b12a89c2c9\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"ba12bc0b620d1309\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"34c453b444446dc5\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"e7b137af0795818c\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"5ddafd63203721c5\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"206c8b4ec6292601\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"5301046d1bbe1817\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"c284fb637743d2b4\",\"/knowledge-medium/src/extensions/core.js\":\"0631897413961a3d\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"2e08dd34fe7c61d3\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"a8b328d62c738f8e\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"797458a51cc66a74\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"a8e5df460ebe59bb\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"7c2683d7f2d8017d\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"a50cc0f1f80ec2d1\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"2502ebfec9909116\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"0f8fc3260a212877\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"d34cebb485eeb322\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"d4ae650a6d0e83de\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"d69debd0b0c2baf4\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"bb500c7187c05c82\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"fd880b72b1d6641a\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"20981ddd7ca4cb17\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"63acd05ce86783fe\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"287498eeddbfacbf\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"9ce474b5111d7376\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"ca29a0140fb6bb0e\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"572bc401b347043e\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"d3dee74b047fcbdf\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"9c6b9e85b1b27df8\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"2480c205bb442f8d\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"2cf9e867c4adfbdb\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"b6c65aa9ab3a7780\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"07883ea14eaec707\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"7ce19ff9b229cad9\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"e00ce61bab54b436\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"d46d0eecb75dfdb4\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"f79a9a3d43900e93\",\"/knowledge-medium/src/facets/facet.js\":\"370d78684bde2063\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"820d8944bd164dd5\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"7abd7ab61e05241c\",\"/knowledge-medium/src/facets/togglable.js\":\"7cc0f66fa6a98fb7\",\"/knowledge-medium/src/facets/variantFacet.js\":\"d73e510add0195f3\",\"/knowledge-medium/src/facets/verbFacet.js\":\"32f31e79e77fb198\",\"/knowledge-medium/src/hooks/block.js\":\"a22c98fbe890ede5\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"0654f89f1b140170\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"ae3f926f75e0858a\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"5cc168ed8bd9ecd0\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"f0cf6b9bbca7bb94\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"618a4609606918fc\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"44e6e955235dc8af\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"eefea9cd61c71f37\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"02c634b62971662f\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"7ef49d50083a4d0e\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"7cbc4196aa4ea84a\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"fb264f2fcef9de56\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"0adfbc5db7ad5860\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"6c44ee6829c24207\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"e47588fa4f96fec0\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"3de8ba20d75f64e0\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"905b69cd10dcaefc\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"87e5ee0563e27c9d\",\"/knowledge-medium/src/lib/utils.js\":\"a9c9c5b3ca56c668\",\"/knowledge-medium/src/main.js\":\"07fc9c6e42beeb5e\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"b32b18608c136658\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"b55f93af06a1ca40\",\"/knowledge-medium/src/markdown/context.js\":\"764b0ab6899e90ff\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"63995c4ab3d53b9a\",\"/knowledge-medium/src/markdown/extensions.js\":\"7e209d8d2787edae\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"4a022019e482b4c7\",\"/knowledge-medium/src/minimal-editor.js\":\"3bc5a739bf27f38f\",\"/knowledge-medium/src/paste/armedCut.js\":\"99660d4ce99d98ff\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"d64a37e74c7ddfb7\",\"/knowledge-medium/src/paste/clipboard.js\":\"52f85131ce0f089c\",\"/knowledge-medium/src/paste/decision.js\":\"71fc6478d8b99ccb\",\"/knowledge-medium/src/paste/operations.js\":\"bc8a9ec10c9a58ad\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"a41e8d7060805baf\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"1db1f5530cf4c49e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"34e534277f5c40d6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"fd019bff1ef77125\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"278a71a41ca5d455\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"59586e943d631a45\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"2ce47b902ffcf5e2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"573394c5ab87b28a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"a81b862e8e3fbc71\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6f49025a06495bab\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"bf0d38decfa9378f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"bfa68fc06eae68ea\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"dea1123522039c1b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a571f2caf3f4522f\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"56b43df8a54c49be\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"aff0ff6ec82e453b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"4ab623ba71ba0128\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"37f6244f26cc31bd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"163ae8b6ac83568d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"c0305bf26fb0dc92\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"d31591ee72f9fafa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"603eca52dc1587ba\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"19dda60d6f9f2718\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"75a291916913e6b0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"1aea622189a7f76d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"df10104ad4024f90\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"c9cc0628ff28a3f8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"7d94a7378e84af80\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"61e0496b30117871\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"3415b24606876548\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"0ce8d603268691b4\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"844f27bfac662ba3\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"db10a074ae373b1f\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"c356aad6ace2fbc3\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"33cd64ab3d112f1f\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"fd10d05ebdce324a\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"ee494b6815a4ac54\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"352c9a213bb3df35\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c2bd2fb05d9c2710\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"76d2bbd349e67418\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"2577502716a7d608\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"3596c758e7b9d215\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"a06701e8b335ab19\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"6eec2572d22a65e7\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"59cd4aa9ab3e9086\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"34ffee1e69aa1530\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"04a123873981d492\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"7279260cac258377\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"548bf1992729681a\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"2fc315bfb4c8c688\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"a05dde3cc4b5ba0c\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"0f26914e4677f3d5\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"e08660249ea9c322\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"1f2fc4c6ae983148\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"fe39b2871fcb7f03\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"0021d5a2c6bca557\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"d77f3190d1f4f7ae\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"7de87ab975e2eaae\",\"/knowledge-medium/src/plugins/alias/index.js\":\"4dc09703b7e7b2d4\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"f25067f893d58baa\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"57ff53e90d5839c6\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"7340f282661d248b\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"d0198041c6ff0ca8\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"89cf124a89deca94\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"161e4480ddc37adc\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"3bec06d95813bd3e\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"bc7881873bba1b1b\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"2dce1b737d9f961e\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"fc704cf135a28952\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"e81a24f3851c2099\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"e85dd1959155dbf6\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"5bcb0c127275c1a6\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"efaccb78958bd03f\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"55cb66c7d5989dba\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"702331badd76d082\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"5bd6b69414f748e3\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"ba28e81837823a4d\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"4b4d8caefa0a17eb\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"a154e63eebb28b43\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"70c19c095c4b96b3\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"51d51f399b3df7b7\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"f6b55fffd724b3bb\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"50b957f135c0e790\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"d9a469dc1763c40d\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"324b0b16aa50d9ba\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"2efbf82745234d3d\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"8094f45049e55639\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"675eda326e202a42\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"97752e9628a56e1f\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"27455ee8dadc20d0\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"1624f8b44255cc78\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"3b3d17592f180d8b\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"dce9c79b78b172f2\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"7f55773108d46f7a\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"4d9b1c61860f90e9\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"9d8189fe824815d4\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"89df7871e41c2143\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"f521eeff67042906\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a38f4f1bc1671049\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"e2b71375ec53b667\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"59caaaed4b5b8b58\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"c3357a056ccd8e24\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"fcf7c1f711f9fe48\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"a74e5b1c9bba7851\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"c63bbf5581e8a927\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"46ca84dfa221caff\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"cde65a19a9034bba\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"744f6e9521c4c5e3\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"0463ed57a4d3cb89\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"511d854596db9a41\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"57ad73a66277f061\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"77d86ea5efb6b9e6\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"714de44a55f1a375\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"0d9a8243d6c326d3\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"5fcb440ab7bef8df\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"3cda574b43d54644\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"ab2808e9fabeb9dd\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"045aded1ac4b0805\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"b6c29beb0b30f96c\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"40c9f8967b2470e8\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"dabe22f85b34e620\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"747f6f2da8a4ea4f\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"0c0f490c71c774aa\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"aa2bd86eacba4203\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"fdd4310479f67898\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"9679856729a19fb6\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"d39791dee1fa6a03\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"b8ea2df4fdfe0e14\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"2a405dcc677cfb35\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"edd42d1ffc97bc59\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"35173cc2baca26cb\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"066f111acf1e509f\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"9f85ce98a9700201\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"ce4f774a4cd6ef1c\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"903b6c5a9f6cc9c3\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"f70db3430b764884\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"0167bf5002c40e05\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"0cd33a80a71e639e\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"21ad361a48983c94\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"f63e59815d4acb9c\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"7122b9672f2cbdb1\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"b5c4d3de77c77110\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"340dd2c90c809074\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"cf6ad297d6614d2e\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"861478c3924d057b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"7243df5f7ec0e30e\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"16f0ea25c59c7308\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"80b72bc3effc1b6e\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"3c7dcfa5738198f4\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"5cea1b397030acb7\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"a2426ae781d42079\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"3b35d10e4feee863\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"b0554f6c5e1c0d54\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"ea8f12d3c8edd005\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"65c7ac2dd3bae868\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"29e526e2cb93d7d8\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"dfbb04ecb6d8e187\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"0a05480d89872bab\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"8de0360a68278d49\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"804e771d8b228f48\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"61f5104b52761727\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"93bafb1e51c7ee41\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"3dbe5d86966246b9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"92be6c9bdfa3eb5a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"952042711aad92a0\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"5a49d7ae29e95b7f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"e49ed81ec53849e2\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"d8b5af424bd1612f\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"84563cbbfa92cca0\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"915ccd05bfa34a8d\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"e6dad98af5e7f632\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"c0be4e8157c24fae\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"7f810b5ba4c6990c\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"69445f0047c6e238\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"f15e93acd67d7bd0\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"3e33ee479de3209c\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"4db2855d42ca592e\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"ecdab2362b4c29f4\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"4d65d45cf30016c5\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"38b60c7bd4bb0ace\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"858cf9821e7e142b\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"57347eefa867290a\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"9b9bb5871762a45d\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"db16593aba11b1c9\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"b58b844d8590b74c\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"d4af1cf4548cd554\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"a766811b080d8acc\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"8ff84ab9cf5de603\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"670db4054e2e04ba\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"8191e0bb894d353a\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"8b7f09255d2c284b\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"943450cb3a9d8456\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"f490a67d6cc5f0c1\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"f7136c1392132940\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"72dee3e22733bc19\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"1c0fcb6267a14dd9\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"82e64292c32b7e17\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"23c15283dfc3ed5d\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"b453d19873d13a78\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"637f2e6f6be734a7\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"cf1e9fc803a2bc8c\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"9c584777539a80ea\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"201714aaf487383c\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"9781dd747a871bc0\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"1ac70f3d6618ef00\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"aa78c6b38b4a2908\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"2677fb8d3267710d\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"b38f3e161fad07b8\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"618e8973278eca12\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"bbcdc502cfb2a66a\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"67669d27f7ea37f2\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"3d297a61f920d2ca\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"4e39ffa77a15f9bb\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"1fc4944328f20989\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"d5fea86e402ded80\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"e0fe1c7e11dd6b56\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"f102c5bb5ed24c25\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"6a5007c023789113\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"a2e34917176617ea\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"01bf85772fc92129\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"c7fe7b8660d32330\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"dd1d9ad18faad7bb\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"22bfe321a2cfc238\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"79b25681243dad25\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"773f2009f773283d\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"443c05433d46378e\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"170342d54d20d692\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"0e238613070a5af2\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"502fbe1283b6f6cc\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"62deaf629d0b19e4\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"86bf63525f61b07d\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"e53d8b5c2d4e63b3\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"7e33aab9d65d1f85\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"dbe324efb9e86d52\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"15acbd6a255cd601\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"b8e8c785157b3ea0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"451ea3e2748843ef\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"58175f54faca1407\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"5d0122e7eb72c47f\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"6635e4193a3f2199\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"8b55099d65426e38\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"4b96411db714f1ca\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"7e57c4c1c4da2262\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"43e124031d3498d6\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"9761dad004e03157\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"60c64f7f8e4145a5\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"abf615e6f4a9dd0c\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"ea63ba75e549c180\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"bd341b77f7c7523b\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"616e8ec8d52765da\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"78f41f1443e1540d\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"9352b8305658ecf5\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"95d484e7babeabfd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"3f93178635cd39cc\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"419e39daab879319\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"b87cee8b93072e53\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"cb58f0cc02ef3c14\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"910f9ce6a88c9d05\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f4a0a5fd636eb630\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"d9482614eb0716a7\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"2887b17ed3514cbe\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"1233beab2aaaea7c\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"75dfd18c09e00641\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"b53d788b20d1132b\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"4a1a2e21020f9453\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"06b4f65eeef67741\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"ff1c2f587ad16408\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"0714c824878c8508\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"4132eaecfd15f674\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"0360cc386d2c1e78\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"4b62b6a8d99791ce\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"024ed9d293f5d626\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"277b5f9f8a828953\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"ac14b49ad126cb62\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"1e4b54cc317bd2d8\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"e783213e561e0ed4\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"2f1aee29206d9c34\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"e25c56db30935790\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"91886aacbae339e3\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"0c592f94796258dd\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"c4579ecf1194219f\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"5921218a3e1c03f7\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"7699513130551719\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"847673f5b0d0bdcc\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"31ac8b4981dc0578\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"eef3e17043c5ab6d\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"316df5863ec2d5bd\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"c55532fe348a85fa\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"1df7a4209d64e7a0\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"7d1067ba4872e74b\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"831f383d8849be6b\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"95c65374928f4f52\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"eb2bc6bd1e211c28\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"34ee9d3bc5308f80\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"cd55fb2ed7b1a377\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"42d375f43b6cc503\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"b87380985df09722\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"b36b65e1959289ce\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"568ee2845555c477\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"1896dd9120dc96ac\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"815c7b2573da2cc4\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"3b802942810be3fc\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"a3d5709da2451df6\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"25851ab95d317bee\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"ad5d71a66b374e51\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"504c5449f5f392b5\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"088143533ace4221\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8c86a38783b7240e\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"ed74ec0b283df071\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"b9d183e1ce2d7342\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"1643b48867d621af\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"63a4da7a6d6fef45\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"d5e68f8eb7dda429\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"78392171cc87b2da\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"677653c75ddc2824\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"472374093a1202a7\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"d86c7c3b5c26e718\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"b60f927b12f1ab39\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"3209cd86d615df0a\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"824aba524ebe77fb\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"cdb44994a487e87e\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"66917a858b6477a0\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"0f7554d464f1a508\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"609be723cca2c444\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"193defe844a0a9fe\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"18b482b7784beb6c\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"849028e21521298d\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"555b5ba9a4f8274d\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"a6fa02575a781d71\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"5ffe8eb6e94bac29\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"2077615181d70a94\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"4cf52f5e0020a987\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"fb3033f570f2eebd\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"c087cf5d203c9568\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"b331b51486cea205\",\"/knowledge-medium/src/plugins/geo/index.js\":\"02642be4a12cae4c\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"22e433d14c21c8dc\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"16629aedcba7e905\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"f34dfe6769e5f092\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"036fdd9a448ab098\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"627f34cea46c80ac\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"f75a58adafb93260\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"67b292442d690e2b\",\"/knowledge-medium/src/plugins/geo/query.js\":\"1316958ddf7b4d22\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"308c083c4e4ccf92\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"97b6fade292f86a3\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"fb8f9956e5a64e88\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"c04b9e3680c25148\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"a07c6618e71f2a8c\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"bb385c1b2575a595\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"50c743e17e30ef01\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"f15dde93262a549e\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"e084f0eb9a76ac5c\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"402aa4eac73a8ec6\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"4b283dcbc8479423\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"a77d76c2f55dd15c\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"8c32e5ef514408ba\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"479cf57c73ce5144\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"2df07a0d6c82803c\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"04dc044752dce1a9\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"96eb7fe1114ffed9\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"aaa6745235cbf536\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"9e023df1b9841174\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"965b8e79d17eb69a\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"bfe9e2c83c1d9fb7\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"6d9a2dc243f546fa\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"bfbc36b47022e462\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"8e4944cb0c55ec26\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"c90921d7f93ae4a4\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"05356aaff530cb46\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"fec19a5346f3f651\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"fab3de513773163c\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"c29e68eceb1e0c35\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"5fbf76eb848c554d\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"bf9b172adf09f2d9\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"f49d21aa03f16045\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"9fb0926c494037cf\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"62ca9be8741f3c4f\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"b7ac2247e78193dc\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"da1326ee42212cf8\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"01e785ea5d02a37b\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"5d7b73cfbb2301da\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"63e51c85d2e4329b\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"2183681136fa9876\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"751b6bd937cdc55b\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"574be1daafd13acf\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"7e25ed490160d419\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"36b4c5726a44914e\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"59a11fe124e7c5bb\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"63e850c6d3e63edd\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"b6d053b41464ca55\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"c220f2e57e028a9a\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"983e7d09bb66b5c9\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"48988b9ddc5ee9dd\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"157204b4ce4db141\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"8c13ed093ec63c42\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"882906a3c779393e\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"ad0f3b22aa8296fe\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"bbc2e2cbc6d18649\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"8bb718a4f7841056\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"8e389098cd5b5340\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"78692fffd979bffc\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"84fcab842bc1fee7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"25d423de77001375\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"fe827c8a3098c213\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"d88792e6af8995d0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"17c8e7bc0e4fa87f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"74014ea5d0318403\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"63cfc06f3e15fdec\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"f594d065a589eafc\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"a3b20e467117c627\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"ddc20407a2d97cd1\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8d2bd79b726803a0\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"2283fa010117cd54\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"b95e34591fdc003b\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"3fd0b3702118ee6b\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"a9585c52154b301b\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"cb453a01e51e957f\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"767393069ccfecad\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"d5cac831544e6ef8\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"25fa41964594841b\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"6131768b1f8637cb\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"cd355c3f1e96e650\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"62698362450cf06e\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"0fcffcc7cb4142e1\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"3473bde81ed79e0e\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"a85550f948b71e1f\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"3fb8a5bf4394e467\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"44499e36c1a0bcb1\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"828846fd4341919c\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"afaefbc01c518bc8\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"6bd3b61a4654a1f7\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"e614c50bda4157f2\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"957fddb4dd15c922\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"9334c56fe18e3ea1\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"54ca62de9b682ee1\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"7a37e9eeb399e80a\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"f44392f3292f636b\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"4e7c2e7ceb92395b\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"49f4565f5e880d88\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"2fe6fcecf7e191a3\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"21cffac67d25912d\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"2a1a6d83e51ed10e\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"45ddeff271208988\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"316e80c8081c8a14\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"72991cbe5d9b6525\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"2b53773c77103c3c\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"120f0200aa9c3d9e\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"182c05295d4a4a7d\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"de65bb0f630fb420\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"d8ebdd40f1ed4003\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"867ad6bd50e782a9\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"b95bad41a42ea4a0\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"a68aef69c65f10a6\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"a003c62aabb1b50a\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"36760ddf6d73ebb5\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"cb70aae033777c83\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"e080dc1c16427bea\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"9b9a42a59318bccc\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"6246c4f0162cc8e2\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"23dfc1b8f1da8317\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"c6efd17e1ed575a7\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"38995d7e538ee663\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"0f33a35438fe9781\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d1d3c683b88356f0\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"c1790f76d7c27c0f\",\"/knowledge-medium/src/plugins/recents/index.js\":\"0b62f07adab9650b\",\"/knowledge-medium/src/plugins/recents/target.js\":\"61362351d9d9d8c4\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"6d421aa70ed93083\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"1b0225c468d6b5da\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"9b407014eb8f3a13\",\"/knowledge-medium/src/plugins/references/index.js\":\"c14feaa52f560d7f\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"8d746721871bf81e\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"5249e6b4991a7ad5\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"a16b52dc0c32bc13\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"11233fcd52b65b5e\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"01799f4a39db807b\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"90d7cd221b5b1eb6\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"f48598f5b520dee9\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"94afc59d9dd0b466\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"8fbc0d76456018cb\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"343d4b46010baf76\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"72fd4037eea82a9c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"cf5ff61ce23243ce\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"9c45c2f177ae752a\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"581162ea35beab3a\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"1bd08662312519f7\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"aaf9eddb0ed5d410\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"55aeee0d0a1bd2e9\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"68c0459a0b520eff\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"2c28b79fa5ee9bb0\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"862252503a0025c2\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"71ad3398247f53a3\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"06b3d40bd429f1d8\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"2c8f6e6a1e151323\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"8c70ae490d0ca50a\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"3b916a6f0856f357\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"30c619e19f00a1a2\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"2c3023f2e3bd53c9\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"6c0ce7ebce665019\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"751ca6886c678895\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"1a97aebadddea73a\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"899e9891363879e6\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"b168d539504298e4\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"2a08a225d07d6b0b\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"741ba915f43262ef\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"6af6f75527aa4bca\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"45804d001b9f91df\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"3f6dc6e0fcbaa2b0\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"10fffd44ae1a2de9\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"628182d26fb008d2\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"e80d6e57b1873d30\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"ac971f4b221b0e62\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"3e143296e0bbc715\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"f5c6bd4821992d35\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"be5783c2423435cf\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"32bf5db71ac04091\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"0689c79b21dcc0b8\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"0053e32f9615fa95\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"11fb2a6933743180\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"da835e44d40bd8fc\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"42d966e88d1087a0\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"c2d6e5beeee07472\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"43c26596d471b8aa\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"20ca4e7144a07cb0\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"959e7ce96ad87ac9\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"a9d4ae6b732e6e38\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"21cfb9a5513ad346\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"a14a926b87a03ed2\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"e30c2d108fd16a06\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"869901a6103aaa53\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"de98ad01490320e2\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"d910e7d59acbb5ac\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"a1789e57203dea94\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"a879c2a651b86e83\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"31d5fdda0979a5fe\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"268d9c227809ff29\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"32a4a06bb64025c8\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"9718e5e14338d46e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"5064a5d3efbaef13\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"564cf47b1bfb02cf\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"83e52cc5bf2afca1\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"e5ec8cf0717c9060\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"a0d9db5a28b08a6f\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"6b603388217999cb\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"1aa82fdc6a24b926\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"28e78da18e95f134\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"a4865f3977ae617b\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"8f9eb2bb60b78aab\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"8c352c1ac4e7be2b\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"f17f0db5c004a62f\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"6a0c1d4dedf09a60\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"d73a37fdda20303a\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"99617e039943ac53\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"61ea4de347215f28\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"60029f6959e3d92e\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"65a9e6db2b63f52d\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"bd9aae64998bede9\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"187378eca9f6966f\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"7d3b9e5f75a96c9c\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"0d1b040ef5ed4e0e\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"957363f59bf029ab\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"41ca564b82caaf46\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"8c01ba3e6fe124d9\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"fa9e7d79e6ec18ce\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"f2e7ce3eb5b129ed\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"66e778372d0c3dff\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"7a31d68743dfff8e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"bf9582a0c398b578\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"dd61546e653a7538\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"f90ee5108edb5326\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"828a392c3f92db09\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"f9488df7d620211e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"f282a1645ccd37c6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"589df2322f4c39ed\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"3f78ce9604bd5b0b\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"ea633b5b4820ab83\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"913c58d65435c562\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"896a7f006f4fa22b\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"8c03f3283512676b\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"10bd08ce6bfc31e4\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"139870980655cf38\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"7a7330a3cad3b4b3\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"d4b4a2f6c1f7fb05\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"c4679094f364c39f\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"7800dfd80adddcb1\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"973ac8ff67a960d6\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"bf5cf05a517b768d\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"b1963b08e5aeb859\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"42e3d5405fa3e55c\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"a99b181d24538c91\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"170a79cb9e7b4c0a\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"0852e1574369a53e\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"6b9ba99d58ef1717\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"b182c7aed56a07b8\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"559958c9fad408e0\",\"/knowledge-medium/src/plugins/tables/index.js\":\"55ae11fde5194891\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"6cf11637a90aa6e8\",\"/knowledge-medium/src/plugins/tables/model.js\":\"e81c07fda8c01d73\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"123d9559ae85b92a\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"01d1324759ccdeb7\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"d55ed03777db7945\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"1327ecfdb0b91b18\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"9eb56a7d4fc5a1a8\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"935892d3895bb690\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"6cf7285ea27e8b44\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"8b5ad5609d0daf33\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"2807bb85b2bdab7e\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"4619cfed46f389bc\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"b9110f717faa0511\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"e4400426e970fe59\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"0fd398cadd28c516\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"e97e174f00fd54c8\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"7fb218bc87108eed\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"1a10ba47d4ea0fef\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"494cc4db07c4ca34\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"fee83a9a2249282d\",\"/knowledge-medium/src/plugins/todo/index.js\":\"2f6eba8c63bc5123\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"889ce84bb3168756\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"f17758d980d172db\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"d4384ef7ee585bd2\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"f23b505c70d61bf0\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"45fd998d68b1d1b1\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"9a8354c79b9cbb35\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"fe1b3ccdd561b5e3\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"81212fea88b39e37\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"ba3d51d974b95d75\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"9825d156c0788808\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"e4eb2f8049b23a8f\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"badfd88198cdcdda\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"749a2bdbf1d119b9\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"76be99ac40e168e6\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"20ba71ee8fb43707\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"e936f359ea4fc792\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"5cf002c0d7dd7b26\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"d091e59f15617bd2\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"3324e5be09e82b7c\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"7436f1365e51d716\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"dea677cd412de85f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"0bcd136cbdfc0d8e\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"b6773dc6c8d4a9aa\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"d44cdfc033762dba\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"062c15a76cfdae17\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"57b7c04c575b077e\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"d94407f57ed0f9c2\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"21c74b652f711a48\",\"/knowledge-medium/src/registerServiceWorker.js\":\"4807b92db81f4f59\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"20978ba3cd20be0c\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"cddad5ce057cb278\",\"/knowledge-medium/src/services/authStorage.js\":\"c5a84dbda6643b0f\",\"/knowledge-medium/src/services/powersync.js\":\"82bae6a5511a0d68\",\"/knowledge-medium/src/services/supabase.js\":\"7809fe486764cabb\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"43eb08f9a59f89ff\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"46af4fe8a6ede38f\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"a9a8bf4b90075370\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"f470feb92d6f7fae\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"37ffe9b45dff5714\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"0944ad62cb445fbb\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"365a8a680e6bb03a\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"73886d6533f48ea0\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"3ddeb4eb4765883f\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"a0f071afad5d7846\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"921bb3068b830292\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"572070fca54e75ea\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"8f0f1f73c599dc4b\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"6309823ec54b021a\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"4b296aabe65f3fd5\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"0e2f50b31da68376\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"26534ccafc0ac2c5\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"a854cc0e944f5792\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"142699d5a2d296bf\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"f20cbd4b0ec1306b\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"58f6c7a508cdb70f\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"197b9d28aa78b2c3\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"1d46922707179df4\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"006b3268f91b8b4c\",\"/knowledge-medium/src/shortcuts/types.js\":\"00994ee620e2fb1d\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"90b50621d92a7188\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"6d0c8c55e53954c1\",\"/knowledge-medium/src/shortcuts/utils.js\":\"87a1c325bfc82dac\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"de9059578f15e5df\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"a75e648948b4c436\",\"/knowledge-medium/src/sync/byteTransform.js\":\"6546aaf8c94e07bf\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"1f43efe04acee3d6\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"2271f00ba9bac9bb\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"c05cb9dddf489b91\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"708a6db56bdbae0a\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"bb28c73d9d089cd8\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"965f362d7ec4b5dc\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"755b485128f1e7fe\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"9e7359c202515c10\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"bca5cbca6cf5faea\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"5c0edce0f2bb39f5\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"f457fc7e387d5595\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"73a0e67b744f8055\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"fdd45a437a9c344f\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"2c71847bce917055\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"2987d7ca32d021a8\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"952a821219055542\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"1527e18bc13fdc67\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"7a36b5054bfd3cbe\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"f0e5407ba054cdf8\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"6101ba56d58f29aa\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"473ed712a45e21eb\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"6d3fd7fdd8cb8b43\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"5c7d32b882095377\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"426826c480b81a52\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"678b4f37f916e201\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"5858b558f8bd01ef\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"0670da451047781e\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"e6f7c71fa3a77cf1\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"a9c31b768c3ee5ea\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"90524d6ce119ace0\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"3a28d8c8b8eb1649\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"8fc6f22e4710bc12\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"846f0d12d91a2835\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"d59bfe24ca2c6ee3\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"0c71477baafdf897\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"cfd16c268a9d2b24\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"f67a0ee7f3b76cc2\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"316fa75dcc8b4e25\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a6dcc6f1f42b180c\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"6062ef34938d5d50\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"3d3a83ffcb06c0ee\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"e26d868d4ece8f26\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"003c1a50c85592c5\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"7646db29bc9d7872\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"6dbdb3658dd180d8\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"a9755d52b558f6e9\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"cf9356cc2c65f4d9\",\"/knowledge-medium/src/sync/transform.js\":\"5b4fc5e0f91f6e4a\",\"/knowledge-medium/src/themeBootDefaults.js\":\"9d0c3946262ef6fa\",\"/knowledge-medium/src/types.js\":\"67211247fe546036\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"69d15330fe990409\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"ceecc22bc089d33f\",\"/knowledge-medium/src/utils/array.js\":\"eb30f806528f1012\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"81c0a45ca2f006d7\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"94b82c05dd720a30\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"93d29e250a48d80e\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"1065ce5b667dec02\",\"/knowledge-medium/src/utils/callbackSet.js\":\"39c3a403863631c2\",\"/knowledge-medium/src/utils/clientId.js\":\"04c08629db6ce0df\",\"/knowledge-medium/src/utils/codemirror.js\":\"97e80c78b235a95d\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"c9f9ca75dd08971e\",\"/knowledge-medium/src/utils/copy.js\":\"37e052718ba5ee2a\",\"/knowledge-medium/src/utils/dailyPage.js\":\"3b6288633c532807\",\"/knowledge-medium/src/utils/dbForensics.js\":\"fef40a0b016f3bef\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"a1442c12bd3c6a95\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"9a6715a002adb5ff\",\"/knowledge-medium/src/utils/dialogs.js\":\"794010f36ff27d53\",\"/knowledge-medium/src/utils/dom.js\":\"05103d915d71ae98\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"127f2168f9a8b2e1\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"64ede3934422c9be\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"904b4ac8ccb778b1\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"9647588dbb56f5ca\",\"/knowledge-medium/src/utils/flipSlide.js\":\"c470f2dd4a399e8c\",\"/knowledge-medium/src/utils/fnv1a.js\":\"e88ed1f6f271844b\",\"/knowledge-medium/src/utils/formatBytes.js\":\"cbbcd8a4c598cbeb\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"6167f02383ff6677\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"c05b40dc3a3db144\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"e8c257c6f5948fc8\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"accacdc47d4a428d\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"d9cc259fdbb3c5c4\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"ec7b57fcca35be7f\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"e971362a10927aa9\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"cadc2f074027145d\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"838afd9e45bf9863\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"49baaafe866a5562\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"5bbd1cf440ad23ab\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"c06519dca64c3437\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"954ad8acb219f260\",\"/knowledge-medium/src/utils/markdownParser.js\":\"ea444ba1ae18c72d\",\"/knowledge-medium/src/utils/memoize.js\":\"83c0475db53886f7\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"876679486afbf951\",\"/knowledge-medium/src/utils/nameList.js\":\"2499c43e3cca7b57\",\"/knowledge-medium/src/utils/navigation.js\":\"3e2ac95133fd1c5d\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"a742a63d45b4ba80\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"1da2315afdd9bb64\",\"/knowledge-medium/src/utils/panelClearance.js\":\"d82c5b0bcf8905b6\",\"/knowledge-medium/src/utils/panelHistory.js\":\"5f3d76e50aa888fd\",\"/knowledge-medium/src/utils/panelLanes.js\":\"e595fce3c64d4900\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"1f15d3cb52e306c6\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"cc400c043f89546a\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"5fcf97f2c604ac10\",\"/knowledge-medium/src/utils/platform.js\":\"d03c6091559e7be6\",\"/knowledge-medium/src/utils/pluralize.js\":\"0b415bafc0712063\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"08afbd55868150c5\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"5952e4ce6b26f2eb\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"3367deef96522364\",\"/knowledge-medium/src/utils/react.js\":\"36abb74980a5d47c\",\"/knowledge-medium/src/utils/relativeDate.js\":\"1ddd256505893a23\",\"/knowledge-medium/src/utils/relativeTime.js\":\"37ae9e534683d43f\",\"/knowledge-medium/src/utils/renderScope.js\":\"b62cde8de8662814\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"dcfa4d5e8280a73c\",\"/knowledge-medium/src/utils/routing.js\":\"b9529b67f904e788\",\"/knowledge-medium/src/utils/safeMode.js\":\"990a8c402a50e3ee\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"e1deee4084d1cf2c\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"d5b1694f3f72c335\",\"/knowledge-medium/src/utils/selection.js\":\"d74402d2c7f5dc7b\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"44c0440776f312eb\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"7d0471d011797e33\",\"/knowledge-medium/src/utils/state.js\":\"3e8e74be28a12dd3\",\"/knowledge-medium/src/utils/string.js\":\"f4ae7ad4f61f1a4a\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"712b83ff5df7b94d\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"e8dfe95542041426\",\"/knowledge-medium/src/utils/toast.js\":\"0046d2c264fbbc15\",\"/knowledge-medium/src/utils/toggleStore.js\":\"1173df72c8693a54\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"eb62850bc6a0fb43\",\"/knowledge-medium/src/utils/userActivity.js\":\"961d544e1b51939c\",\"/knowledge-medium/src/utils/viewTransition.js\":\"8bc5722fe36bb54e\",\"/knowledge-medium/src/utils/viewport.js\":\"99e7161c1b1f036c\",\"/knowledge-medium/src/utils/webLock.js\":\"ddf4856dd30a8926\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"43e4c37802f0d719\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"3415b8e508af3066\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"09a8c9d31bfdf74f\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"9065b4aee0a531d2\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"1258de910222622b\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"850e581e4a857b62\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"76e466f5e4bb1b3e\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"559b7bb5009b2d10\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"ef56d1c240b7168b\",\"/knowledge-medium/src/vendor/react-dom.js\":\"df01afb447ba5a45\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"a33d58add70e7c69\",\"/knowledge-medium/src/vendor/react.js\":\"b5d62758d4bf0ebb\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

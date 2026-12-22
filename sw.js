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
		buildId: "61389eadf0b6-d89fc1a4",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"d0140655ec776efb\",\"/knowledge-medium/index.html\":\"d0140655ec776efb\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"aeabc631a7b3a392\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CHA22N3O.js\":\"ccb00549b5c6c96f\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"1dc70219fa754e80\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-C9m8Ktpv.js\":\"ca5923b2ae8607f3\",\"/knowledge-medium/chunks/FacadeVFS-CsHXX-dT.js\":\"92b4d753fc5cb9e5\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DJ-i1l1j.js\":\"25265f81a94ec051\",\"/knowledge-medium/chunks/MemoryVFS-BxOo2bqI.js\":\"b996f467370e2cf9\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BAb1IH-F.js\":\"95208b00a73b0f69\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CLKx4zBf.js\":\"75ec610a10b9efee\",\"/knowledge-medium/chunks/Preview-BaG9H3Qw.js\":\"59770a6978b4f301\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BzlLWAcr.js\":\"495f6b56018bf191\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-J1REaPgx.js\":\"10667b52d164786b\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-CcHlNMPE.js\":\"d066336f4a432e90\",\"/knowledge-medium/chunks/freezeExtensionImports-D0LvJY7e.js\":\"ccc07ff376e99663\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BR8vKq1P.js\":\"67291f57cc1ec6d5\",\"/knowledge-medium/chunks/react-BeMhvbwB.js\":\"1e636aef072827ab\",\"/knowledge-medium/chunks/react-BoACdDtq.js\":\"e14a522d1a4cae5c\",\"/knowledge-medium/chunks/react-CPtR6OQ9.js\":\"9e657eb1dc16a149\",\"/knowledge-medium/chunks/react-CR8-81wQ.js\":\"c849389bacda531c\",\"/knowledge-medium/chunks/react-DkhYcAoF.js\":\"3ed5a6435fe1f28b\",\"/knowledge-medium/chunks/react-ORY2dwer.js\":\"528e8366c7c728fc\",\"/knowledge-medium/chunks/react-VUiGCGQC.js\":\"ffae088231390c29\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CRiNgq6N.js\":\"293210b7515872ea\",\"/knowledge-medium/chunks/react-dom-server.browser.production-2GY_lARd.js\":\"e1fab70f5d2a0257\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BY2mwFhr.js\":\"bc763f9039a522cf\",\"/knowledge-medium/chunks/server.browser-TFrj9zV_.js\":\"4ee023946c39db7f\",\"/knowledge-medium/chunks/textarea-DV3pBGHI.js\":\"358e290a5b7ac631\",\"/knowledge-medium/chunks/ui-BvFWgweZ.js\":\"3fa10ae6efca6798\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"a653f544c9893cbf\",\"/knowledge-medium/src/appUpdate.js\":\"f261924672feafea\",\"/knowledge-medium/src/appVersion.js\":\"7471206a9527be17\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"73a2c026060c78d9\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"b5790d76fcbc2467\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"1049cd90cbb5a916\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"2f49bf7522d24c30\",\"/knowledge-medium/src/components/BlockComponent.js\":\"f069c723ef533f25\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"42215fab957cf956\",\"/knowledge-medium/src/components/BlockEditor.js\":\"af4006c2a53ca859\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"707f06738ded0df9\",\"/knowledge-medium/src/components/BlockProperties.js\":\"0c3f4cab26ea6a67\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"c9041ce721b33453\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"7112d4efa2e95e20\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"8781bdf2d9b40d63\",\"/knowledge-medium/src/components/DividerHandle.js\":\"6f2c8603dd57e8ee\",\"/knowledge-medium/src/components/DraftEditor.js\":\"85c5296679e56430\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"4031a934cc877cba\",\"/knowledge-medium/src/components/GutterPill.js\":\"cf24acbaaf718330\",\"/knowledge-medium/src/components/Header.js\":\"1e31d5cbd0afec9d\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"e8f77587402f91cb\",\"/knowledge-medium/src/components/Login.js\":\"66c05064dc10854e\",\"/knowledge-medium/src/components/SourceReview.js\":\"41d57e9b4b8b343b\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"273529c671817e42\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"790ba79312751313\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"439ea68bde732cc7\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"30b756edbf86afc4\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"2952a88284d45475\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"6458322219f06708\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"693338b6713a4e65\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"33aa65ed575f0590\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"3eae5de05f1a12e1\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"45b38f1f2c2105d9\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"cb2a2800b076e9a4\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"e8a45a3b30f2dc39\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"c3efa7be12a52872\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"f479fd9f85ef23a4\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"de29050121b2961d\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"97413b00b41ad5f8\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"56781aa1855ba3bb\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"8095183e60b94ab2\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"f59a1baf4150def0\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"fbdbdc39ca444d15\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"01a378f20f7077e8\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"c9526dbff6ebdc4f\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"de7e094e28380052\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"f417998d1dc80671\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"92f0fbdc14e3bf25\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"9abf2236d2e70039\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"65fba2f29d83616b\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"a9bbbd4329f78484\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"92127e4ec947b417\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"744e24853ba9e098\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"4b598716a79857c9\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"9ff8732da60159b7\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"ad6db063195cb91d\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"562eee82122785ab\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"e4a371f4220fe34d\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"aec3b2e39aa80911\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"000d8dad1c4713c8\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"5a81072bad99e2d7\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"b11a1fcb20e549bf\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"abf48b7091fd2654\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"854eabe7b28ea7f5\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"9b097212de7fce17\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"cc7ad3bffe4ef4f5\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"7351cf7ff74c9ea5\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"82d150e38522e424\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"bfaf84a501f7188b\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"52b67527bdf60a2e\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"3ce44ad30426f2b6\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"f907baad0e36d5c1\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"59263da799a353a7\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"c02731262d32840e\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"901706f6aefadb6a\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"74a78089c1b43af4\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"7f99a55b4f72fbf3\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"4346edf09fd9d992\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"d9447b12db05c27f\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"1429f8fefe90d2a2\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"d400e8de348c355b\",\"/knowledge-medium/src/components/ui/button.js\":\"ec415d6ec38ee83a\",\"/knowledge-medium/src/components/ui/card.js\":\"2c29d02c182e151c\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"fa24fc2f38b80b05\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"21bbff150c8e11a2\",\"/knowledge-medium/src/components/ui/command.js\":\"cfb3f2321a373310\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"c5bb7a4ca8ed19f3\",\"/knowledge-medium/src/components/ui/dialog.js\":\"9590eb191f5d88d8\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"5cc4c3b172317559\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"e9cdb8f71bab7aad\",\"/knowledge-medium/src/components/ui/index.js\":\"ea6150bc1d72180c\",\"/knowledge-medium/src/components/ui/input.js\":\"3ffa47ce228adc5a\",\"/knowledge-medium/src/components/ui/kbd.js\":\"27b014ccd1c70eb9\",\"/knowledge-medium/src/components/ui/label.js\":\"086a814b0fe213e0\",\"/knowledge-medium/src/components/ui/textarea.js\":\"1b102dec8410ad83\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"0d118f1050662bb2\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"56262c4bc3148628\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"59028e3c1321c3b9\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"8914713227a996bf\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"96cb2ddc611e4908\",\"/knowledge-medium/src/components/util/error.js\":\"97b014994b614ec4\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"c730d29e3e8de89c\",\"/knowledge-medium/src/components/util/suspense.js\":\"4c1dc93121a4f7c7\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"a058fada94fbbfff\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"b6cce18973e53500\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"8a0fbf4dd32c70b9\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"16f06fff8b18f6c7\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"361e9b072699bfa9\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"724b8ee06c3e1cbc\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"36abb7488c93b29e\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"7ebf11111138556d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"f8df1329a67ebbc6\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"1a16d5de929d261f\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"9a4f4c36def0aa2f\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"da6c64d2f5b4b6aa\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"936641da20ffeaac\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"e684b5b6ab5c9cb2\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"81bd8cd13c988aa1\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"0c31233795486ccf\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"7a50c2bc68f5c5f5\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"5b05a09766988756\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"b17b571bddee9785\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"959a78027aada5a1\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"695031d921d31512\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"677f226c8bcae615\",\"/knowledge-medium/src/context/block.js\":\"3896a6ba5ddb3738\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"167ad7149edf56dd\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"0cbb0d164456b994\",\"/knowledge-medium/src/context/repo.js\":\"fa2dda31f2cd872d\",\"/knowledge-medium/src/data/aliasClaim.js\":\"fd6d944ac7d50c30\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"d65bffd6e2e43796\",\"/knowledge-medium/src/data/api/blockData.js\":\"b9c8df7218cc0d36\",\"/knowledge-medium/src/data/api/blockType.js\":\"06110c0c04a63b46\",\"/knowledge-medium/src/data/api/changeScope.js\":\"86ba5c77088e8af7\",\"/knowledge-medium/src/data/api/codecs.js\":\"7b5b798a4f4ce5e4\",\"/knowledge-medium/src/data/api/derivedData.js\":\"8e036ae2694fab8f\",\"/knowledge-medium/src/data/api/errors.js\":\"88cba4483ad02ee1\",\"/knowledge-medium/src/data/api/events.js\":\"5015ea99a887a477\",\"/knowledge-medium/src/data/api/handle.js\":\"5e24e9ed85609c73\",\"/knowledge-medium/src/data/api/index.js\":\"d811b1e1bd36e53a\",\"/knowledge-medium/src/data/api/mutator.js\":\"2e4d4c658c5db0d7\",\"/knowledge-medium/src/data/api/processor.js\":\"685094c372234bec\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"08e0beac3c35424f\",\"/knowledge-medium/src/data/api/query.js\":\"e470c4c644d175ec\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"2a5acd0fc0c3f6a9\",\"/knowledge-medium/src/data/api/schema.js\":\"5e24e9ed85609c73\",\"/knowledge-medium/src/data/api/tx.js\":\"5e24e9ed85609c73\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"15761235e2d480b0\",\"/knowledge-medium/src/data/api/user.js\":\"fd8a7e0013ec09c9\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"3770cc945a67b498\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"1305850358c7c9e1\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"1a8e47908200df66\",\"/knowledge-medium/src/data/block.js\":\"365f2ebcbe33d428\",\"/knowledge-medium/src/data/blockCache.js\":\"fe6337c1db38ff21\",\"/knowledge-medium/src/data/blockId.js\":\"d005cf7f48af4871\",\"/knowledge-medium/src/data/blockLiveness.js\":\"4189855ba2c989c6\",\"/knowledge-medium/src/data/blockMerge.js\":\"e93297ea46e1b4b6\",\"/knowledge-medium/src/data/blockSchema.js\":\"3697e0927b34fccd\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"637cfe0174f73da5\",\"/knowledge-medium/src/data/blockTypes.js\":\"3c88dd5ce55b5bf7\",\"/knowledge-medium/src/data/childrenView.js\":\"8e68394275b60f42\",\"/knowledge-medium/src/data/clientContext.js\":\"c146cc89f02a9d53\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"a0080a73e7071864\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"0d30ccd958a2ba2f\",\"/knowledge-medium/src/data/derivedIds.js\":\"50712263b97bbf9b\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"d1e028e6ff8022fd\",\"/knowledge-medium/src/data/facetBridge.js\":\"805f86f4eb001be4\",\"/knowledge-medium/src/data/facets.js\":\"542907fed5995a66\",\"/knowledge-medium/src/data/globalState.js\":\"c1bbbf908f874eff\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"d5d581b5422fc5b3\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"ebe90e4eeeb47d83\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"04fdafe61b2ee8f0\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"9d8073a927160fac\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"ccd3935d90ecd088\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"2a79804c299f4a37\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"28fde6ab0c30bc48\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"33e2b0898e16bf35\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"84376c86b25ff6af\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"7bc574c2b8c2c225\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"dc503e90e52e719f\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"da3e9e590f5f9a70\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"0bf803450605e688\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"3acb4c3d99d6b27e\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"13c50f8d4938d4c1\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"04c686f9fc751394\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"5eaf7b6361f6c0e1\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"9f4bedacf033e372\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"57d2fecd603c2538\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"3c41b4ed0f4c10ee\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"4d4a80c85e9ccc47\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"992100c8346204ba\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"c6e6c9d518f1e490\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"3402dd26cd309c01\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"a0407d8f322c967c\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"33b92452373f4362\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"ecdbb7c153fb8bda\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"50b87d77da75898e\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"0f418a8a8e44630e\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"b008400cb9f7f6f1\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"1b5810b1fcfef1ce\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"b3d4ed1fcafdd8d3\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"7d015d9727e619cd\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"486da41499214c8a\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"ed058eee42ec871d\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"f845d5883ba2b48c\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"0af75a70167ddc79\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"2f99d4d0e182cb88\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"56106221b8fdc18f\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0cf687668163aaad\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"1555897a5fab7361\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"9807ad70efa197bb\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"c57774aa78d08f20\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"01a4cace074599a7\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"7c830664ab2f5216\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"18ccb62693a13241\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"735bfe1417b218e1\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"59dcc18faae5b785\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"44eb73bb3449596f\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"34800aba6358531d\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"0a7433e0bfbe7d21\",\"/knowledge-medium/src/data/invalidation.js\":\"c27261cf7379d98b\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"4cf5eedeead84632\",\"/knowledge-medium/src/data/kernelPage.js\":\"02eb48acfb6aec55\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"95999b497be587c8\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"e74531ad9606d5fb\",\"/knowledge-medium/src/data/localDbStorage.js\":\"2a86cb670d21f552\",\"/knowledge-medium/src/data/localDbVfs.js\":\"a59dd4de11368ea2\",\"/knowledge-medium/src/data/localSchema.js\":\"35255ac0ac829373\",\"/knowledge-medium/src/data/maintenance.js\":\"af0a980d18ef1d4a\",\"/knowledge-medium/src/data/mergeProperties.js\":\"b72005550946a9bb\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"5e1c9ed127a997ef\",\"/knowledge-medium/src/data/migrationsPage.js\":\"f8e734742fc97e7a\",\"/knowledge-medium/src/data/mutators.js\":\"6269ca24d4cc7912\",\"/knowledge-medium/src/data/orderKey.js\":\"4c793f645160ef7a\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"6ebdaa1b1495d346\",\"/knowledge-medium/src/data/outlineSurface.js\":\"9595acedbc68427d\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"293e3fc5e1c6a355\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"cb6cbc8aadc551d0\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"2cf0c723eb21afba\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"a4c7647922c8f9b3\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"31e64e63c930a9e5\",\"/knowledge-medium/src/data/properties.js\":\"cea4b2e236d7ee85\",\"/knowledge-medium/src/data/propertiesPage.js\":\"3b4fe9065c11bd32\",\"/knowledge-medium/src/data/propertyChildren.js\":\"863f6b0b6fca3b67\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"89178464b1348bad\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"b438fe64dbc0ec58\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"f99264c9a0c472d2\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"bd4a0f44fd4aab6c\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"c0ee5d1811885b48\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"908d9341aeb5dd49\",\"/knowledge-medium/src/data/propertySeeds.js\":\"4d2efea005b7cb98\",\"/knowledge-medium/src/data/recentsPage.js\":\"4864ecb152e0f040\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"e968b6627b418bbb\",\"/knowledge-medium/src/data/referenceBlock.js\":\"364a79b437c42009\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"82075a0bb61cd490\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"6d9b7b7ba0457d9b\",\"/knowledge-medium/src/data/repo.js\":\"6b078f81d4bf3d4f\",\"/knowledge-medium/src/data/repoProvider.js\":\"d57a57592b6176c5\",\"/knowledge-medium/src/data/rowProperty.js\":\"672fbc6cd06e0bc8\",\"/knowledge-medium/src/data/searchFilter.js\":\"7dd1a9f53cc922ae\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"81764fe67eb65427\",\"/knowledge-medium/src/data/stateBlocks.js\":\"76812c29c4992ba2\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"861bb1df37b63025\",\"/knowledge-medium/src/data/structuralInsert.js\":\"432ced5388ed9895\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"034ea8d9c399efa4\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"25a4bfed2321ff63\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"46e56b66506a3b07\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"6febf64ca5358e21\",\"/knowledge-medium/src/data/targets.js\":\"adeed1246345255b\",\"/knowledge-medium/src/data/typeColors.js\":\"4862e7342b2dc395\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"9c02dd16a9078b4e\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"7e931f333e365a90\",\"/knowledge-medium/src/data/typeExtraction.js\":\"4cc1d441fbe722ab\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"ba5da1d6b0db95ba\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"3baa22c42e8b83ab\",\"/knowledge-medium/src/data/typeSeeds.js\":\"165c33d04f98e0b9\",\"/knowledge-medium/src/data/typeTagger.js\":\"a5e29a6925722b26\",\"/knowledge-medium/src/data/typedRecords.js\":\"be25507a397283fc\",\"/knowledge-medium/src/data/typesPage.js\":\"e0f8ca27eb18eb8c\",\"/knowledge-medium/src/data/userPrefs.js\":\"c5a4ab09f7361c27\",\"/knowledge-medium/src/data/userSchemasService.js\":\"bac7589d1a595013\",\"/knowledge-medium/src/data/userTypesService.js\":\"9645ef9aa9081534\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"007aa798a0944434\",\"/knowledge-medium/src/data/visibleChildren.js\":\"d3af311bdc1ab513\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"a6561be5c46959b0\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"cab5fe4fba5a5b24\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"9fb72725fc4a3b38\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"d045ef982f2e625f\",\"/knowledge-medium/src/data/workspaces.js\":\"c4caaefd1e20ffd7\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"2fbee332a26abcb8\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"c8ea228609739f66\",\"/knowledge-medium/src/editor/atTrigger.js\":\"94dc5483f1b1f9e6\",\"/knowledge-medium/src/editor/autocomplete.js\":\"4a6fb0bac8ca9476\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"2525933d829306e2\",\"/knowledge-medium/src/editor/contentFlush.js\":\"8a61073109c56fd5\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"2f8ad104556d4d2e\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"d5e7d8baa0689a15\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"b1fe94ef45e23c55\",\"/knowledge-medium/src/editor/insertImage.js\":\"5c8dcc4ecd2907b5\",\"/knowledge-medium/src/editor/openReference.js\":\"1f21b01bc3bf5260\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"e2dca8fb89195404\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"31029bfeddbc144a\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"00fe1010b9338734\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"2ebd4f76ea0bf4fd\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"10d9646095e2216c\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"f72dc4bb0392d9cc\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"7b5a5ecf7e91a64c\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"01c37114954af9fe\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"50a6ad5d6244ba57\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"8f6dc8ac5c90b5c7\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"bdfceb4f07516e4d\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"589ffde8d0916b64\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"194e87e536f91eea\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"1b203fc94cb147e8\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"04b4f850339ab723\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"484378aa39c99362\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"11888ce5b7b91017\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"a95d849b9af84644\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"005a30413ff4a802\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"92964e2dfa159fee\",\"/knowledge-medium/src/extensions/core.js\":\"72403a49ce483f31\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"796ba4177de91075\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"802333cd82dbfaa2\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"cf4d5ccb55eff3fd\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"8aa7026608e6249b\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"66cc81cec6ee3337\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"69fe9f7d530d9a1f\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"e6250b71afa3719d\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"874dbfabd0667261\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"e9370917d0590efc\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"33bf5a903f8530fe\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"06f4763f550f59ef\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"048037fc661a0822\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"b7ec51a408c2382c\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"1bd76d1abcd0c9ed\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"d2a1352e54ceafe5\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"c699a1f3162d62e5\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"be1d51f8612e33ec\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"3a325d2a66a11531\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"91d490cffde2b58b\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"175d286caf62dc18\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"971716c3ae96aa51\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"eda219a3fc26e34b\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"0b6807bd5cd94e27\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"39d09b391aa007f2\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"ba83b5e8f0401b54\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"5a512fcf36001d18\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"e7b58e36a480ab7d\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"c81007479f7efe1a\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"fe36a325c771cf22\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"27bc078d016f0933\",\"/knowledge-medium/src/facets/facet.js\":\"2253d7a1c8183d18\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"ebf2c5fa90a7ff5f\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"3e5839e56b1fa026\",\"/knowledge-medium/src/facets/togglable.js\":\"0dc20292637e6c18\",\"/knowledge-medium/src/facets/variantFacet.js\":\"9634cb253221134f\",\"/knowledge-medium/src/facets/verbFacet.js\":\"27aa5c7abd638770\",\"/knowledge-medium/src/hooks/block.js\":\"83d69e204c9590fe\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"3f2bc3a03657c615\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"549cbc2f967da5ed\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"a8df345d9ddc9830\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"d4734f8c4f229064\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"301ad6c5a43ae84c\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"47abb710f03a2b4a\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"a6abb36f4eee832c\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"260f275ea5d38cc2\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"b0514c2d10b53d6c\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"b69a403abe2a070e\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"e5d5059e7e9b0b2e\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"c5f6b2d317a1106b\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"1e5d2e73ed7f4bcd\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"733f5ead243c7886\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"1d63086326cbde26\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"f554fd0419d1d8cb\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"39f38e0e346ccba0\",\"/knowledge-medium/src/lib/utils.js\":\"86312d11dbb42e23\",\"/knowledge-medium/src/main.js\":\"a160d3dbb83c2801\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"4383c410a211f3bb\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"7e5a44e6351927b1\",\"/knowledge-medium/src/markdown/context.js\":\"102c5aa6db3d1c5e\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"c9d0402ab8bf043e\",\"/knowledge-medium/src/markdown/extensions.js\":\"f0b630d959a5e1fe\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"6ecbb499dfa4cdf7\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"aa20cebf92a4a782\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"0596944ef3b89cd8\",\"/knowledge-medium/src/minimal-editor.js\":\"d6b9e6f8948eba50\",\"/knowledge-medium/src/paste/armedCut.js\":\"ac8993e21b667cf7\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"31ec2dd671468b75\",\"/knowledge-medium/src/paste/clipboard.js\":\"39bcf21792048b20\",\"/knowledge-medium/src/paste/decision.js\":\"27cd01af0ca7e2fd\",\"/knowledge-medium/src/paste/operations.js\":\"3e54f2e6d5a53b42\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"7d0d5bcb731b21b0\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"be88e6407518af78\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"fa038af496fe441a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"deb9f4fee54bc1a4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"9b3634283255c5ea\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"2a9d946f7efe3438\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"33b5084ebad82b40\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"71280888c9e6ac37\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"18c34189fd8b51b4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"4f8179b16ab01030\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"fb0c5983d732bb5a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"407d48237b46971b\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"401f27145a491c0d\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"e314ead00cd4dd05\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"c12f8b55fd93dd67\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"08866036a00611d2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a53aab7d724258e4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"1c0aa8926948f32f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"ef1fd80058c5f27b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"625fa470b7b495ba\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"853f10089a4f77dd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"9e03ca4f1f3feb88\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"5a03a7a1f4287235\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"b0d3f6fdbc1523d6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"459600b630d0f152\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"c4ff07f9fef6be09\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"9f2d16d87a3e0f3f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"5b6455d5165ff5c4\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"0aad612d1956f492\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"a53919dc05365a27\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"8adc65287edb4ebf\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"be4a6ad0ec05e481\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"9741bd93e0e21210\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"f19b46aba253d8fe\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"969ec2f404aaf95d\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"33a772a0899ecd26\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"85146317585dd0e4\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"46022b4ef4b0384e\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"fc42127010992263\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"70a8abc20da7f6df\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"ea2e5d8a7bdc6b64\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"0a268ba6f1ab1baa\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"b6b1cb8797f12619\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"089807016ee73284\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"650cca51a407388f\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"13a1b5b401f7ffe0\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"06e412ac970b7b08\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"ba993944f4736ec9\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"09b20323c59fd682\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"4f051aed50ff8d0b\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"b486a8a2236f7740\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"b8cec11b4e2c3352\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"395869222b6357ee\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"98683bd5324dedcc\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"7d0bd188e06b5bf9\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"649acdeecdd9677d\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"97f6fff4cf8fc456\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"3bbfe87dd4d48e5c\",\"/knowledge-medium/src/plugins/alias/index.js\":\"2664bdda51e2b66b\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"ff22de751ab56c1a\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"9f0046046fb21d1e\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"30c456fed103230d\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"876e7b7fc52c2f3f\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"5ba334408427fd1c\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"1910e308feb8dece\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"5def7701a0650f35\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"860cc465b4699d69\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"b772037c3dfa7031\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"048949aa19f1ef2c\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"a3efbc271a169afd\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"fce5f2ba8e83a114\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"cf897cb13dcdb328\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"2e3fa85d36083f08\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"72ebc7dad5b45f86\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"ba9ce22c29756bf8\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"dc600e1751b033dc\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"9eba2aee86933210\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"26b896b5c83ac13b\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"287de19c13b9c60b\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"1e95275eeb27223a\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"5957d7e2b7551442\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"b3e9d565c71ee47d\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"7d4f31bb5c050330\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"4c6f9f5788a53bb0\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"d6b7aabe38ae933e\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"a93b967338ab5502\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"f19c35254b86a2c3\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"4935d244d593b0b4\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"7d6a082421994671\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"6671a2de5a30b8b9\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"4be393a57831c79e\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"955f5d6aa06e28b8\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"c86a2c90a190cdd8\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"67aacef4493b9d2e\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"22641fb53a221844\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"d726070368e4c3f8\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"26836a1edc226330\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"aea7439a4e8d154d\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"e46658093e58a5be\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"10388821c82c50f7\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"7ee9e4b17cb1d27e\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"078b731fdb8e154f\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"5e6c10c5cad39fb2\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"b0dd6ecfb53faa96\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"666272b789fdc44c\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"ed6c8c39367b68d1\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"c17756dd97dd93e7\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"455d6162a3ae45da\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"09a2ff584ac0fee6\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"842b08768a8e384d\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"1f8235fde9729b0f\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"c1b5e498339f0568\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"376e880bfe75e2bd\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"d287470ac18c900e\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"5351750187a44d5a\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"81412e35682d8a37\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"e088b878a265f361\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"2f6965491e7f19e3\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"6a309a5b6ede05f3\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"5a07ef1d388f1901\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"acae3a2f9ff83b8d\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"0247aeba66d7b0d4\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"6d8bfc9f6a268fb9\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"cf5392e6973a7233\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"c67537117f9fdfa8\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"4179c0cb7ce8a867\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"fddf7a92ec8da7fc\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"e2153cb1608b32bc\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"c5b45fcf2b00c7a8\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"0d92cd98c59d248e\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"761a4d91b8513143\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"4069f39c1c475f46\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"dd40c0d126bd13d8\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"21b6c91fb6777504\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"15f08fce9535ef31\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"bbb7a0be287f505c\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"9c5a89232dd3b4fb\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"2a763ee8454cbb73\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"b35e7579afe44643\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"2d8d2057c5a9b49a\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"e32dc87e255c288c\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"b5a6ed7f35e06846\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"ef14f144a61a1a97\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"ca886eb0b01daa6b\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"dcb807d427a31baa\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"d07a57c02441b9ae\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"d1e61a27f33ad404\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"1dc43f9b011f068e\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"0a15290297bc9f09\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"8e9fc53dc6039f62\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"1817d7170134f376\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f0561ccfc2b924b1\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"68a14f3c8d26aed9\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"b7a6021d2f58641e\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"126341785254a24a\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"72f8bb42a34cb0b0\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"ae2096f04b8ec728\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"56b36d018af95e8f\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"458448c5c9f48f96\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"20f19056e59a3242\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"c792093ad03c46a7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"8e0a6d904ced2e44\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"918ebdd62e7daf02\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"f025998eab68114a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"86c8a2d2af410ad4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"845bebbf6077c360\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"5a1b5dbfa2dbaa5d\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"fce7322d01d7d1c4\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"e435d0ee55611fe6\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"74dd963329cfef0d\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"9a949e360508bb2a\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"79336027c8737f9f\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"935b683330a46f5e\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"9d1c2553dbdb584d\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"01928054e10bfc92\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"2e5a7c8ec7d7954d\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"dc2125aaffb5d122\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"b0ae772e8154cd67\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"b9ea6adb939d0c5a\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"df169c2dbb42bc36\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"de12f369c7b931ed\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"c929b12b1bf3a648\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"0b89c5ba6e50e5b9\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"acb7ff6e09345f3d\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"3249d732031d16e4\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"addbe3cc7b9250bb\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"0207bfb02145e190\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"29a56c9101d9bdf8\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"a75b3be4523afeb9\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c43b2187adb2d1da\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"81d707c07e0a21e5\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"744e3a5af611c555\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"3f14f1dfe1dbbb28\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"fff9f967273c79e3\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"d99f93afffb4a08d\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"d9927156b7c8b9fb\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"fad2d308a8fffaab\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"95eda55ed8d89472\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"58d63eef12dbec60\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"6ace3ae848c7ca67\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"7b0920d5d62e36ce\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"64a24eae2d63aded\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d0efbf451bb5014d\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"61fc44fe837cb83f\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"38e63efe92bff49e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"cfee075905c47430\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"8fcaf0a5dbac8c09\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"01ba653e6caabb88\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"89209efac84af745\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"38c2741a5494f83d\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"818297b44ca795d9\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"b74da2db5a6c9080\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"292ab20dd0ebc5c8\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"62908edb60e4bbcd\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"61f65ef91866f0c0\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"0932bed5c2497b13\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"9e02151c163b6553\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"47c78a769d001f2f\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"d5be9f3fdab52ff2\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"830b53a9399b0dd0\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"590636c969f1ded7\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"c2a423ad1de580e1\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"b493fbc01722b597\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"387770e38ee708d0\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"dc0d6f2f74b457f6\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"a42fb3b20935812f\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"72c2c51f96022476\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"8c61de6b5ce487d7\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"6097cf27aec361f1\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"ca5bb10c3d7b485f\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"a36be838b0c9248f\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"89360cbb485b04fd\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"f7eff5bc1b9c56d9\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"70dfc6605532d7f3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"748fb4e3f71874bb\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"6d5b9e59bea42445\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"46a1114a3fbfdfb5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"ca2905bbdd76c36f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"66773dbd0dffae83\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"f4d28b76363ca1e0\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"0c697e7089e295a4\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d4996b922c76f3f5\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"e429f76b9e168671\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"d749f1c235781ee7\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"dbccda70f369e92b\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"b69a7924e2e61792\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"4e6ae84b2ce4cd70\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"d474ca5774eb6c42\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"6caaf02762ac8a1d\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"c99a86a1657401fc\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"d2e3cca8363e5950\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"ed803c9ee4d60997\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"1e327c5fbbfccdb0\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"a6d3e9cafcf8b1fe\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"8882ffe6758835ee\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"ea26056fa8d4dfab\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"fb9c735c1c820abe\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"2c7a784d19f47ca5\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"cb858eef3b78171a\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a7cd7dc9785959b2\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"4ef7159412e797f1\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"91bc2bef8c27be9b\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"c31b926141143dcf\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"0af338bf553b33a9\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"8ada55fe6fff38fe\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"8a8e54ddbecc10c9\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"c7650f667702657b\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"2df90928bd6daf0c\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"4df7ea11a8d243b2\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"fe702a05249b5bbc\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"685cfda26e9f7592\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"c02653a0f11f4a76\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"bb56776185960493\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"4d804a802febae12\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"30a7d722ce8ed3c3\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"adab6253105076a7\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"c727d2cb9e72e9ca\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"f6df8231f1a9b085\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"d9298a3b734bd155\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"eb1cac3ffc5c04a9\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"251251a34115f24a\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"d74770dd353db539\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"515621782b39dcbc\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"bc586be350bd6a9a\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"4bc8b899bedb092f\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"33fad9cdefa87267\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"812973b2cbb28977\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"ef307d161246cfdd\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"d950f2d80fc2ea19\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"8e0866b817553ae5\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"1ae981c79b2f2f17\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"89876d187b43265f\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"7d188d26cdc2e083\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"88732b10ec7d4a1e\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"a84c94cc17b5d40d\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"0961f37d768c5409\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"99b605166ae03af1\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"def044d719113978\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"7ccd85496d138e6a\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"634f18f37395276a\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"225e192fd4d79cd3\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"d8a651afa15640c9\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"029578e330f28927\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"1459528adc9a6604\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"330a92bf441460bf\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"2c64e31f3ad752e8\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"4e4be659da2105d7\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"842a8258b32fe09c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"13d6cc7b01808041\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"f000661a81618bd7\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"3da279ee8e51d894\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"9cc015b9585047c0\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"e09cad3fccb3e3b6\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"723bed3bc9368b41\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"7097817af5349994\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"6c4c418b1d8e26ef\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"1aad5738f57f5565\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"1474b47f114a3d0c\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"f971c765b203a2e0\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"19d5afc74d4510a8\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"d6339cf9cd088593\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"965bc868ec2ed9bb\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"ac8ad47a3b34f882\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"0335f96f3c74eeff\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"96a562ca886449be\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"e22815206a5f6a56\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"39a2952ea2b33099\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"22dbec4fe832cfc4\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"011e9e2736b2ccaf\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"f4415e3233d131a4\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"7397bab9ce46a58a\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"1d63a530aeaa9cbf\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"3a6de7d08852cfdf\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"249c17baadacac9c\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"6edb139a099d22a6\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"a42c464186f732ab\",\"/knowledge-medium/src/plugins/geo/index.js\":\"acc31e9c3bb0094c\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"411a954e99e46e33\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"acc76ce4f6b744c6\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"73c034a765cbfca4\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"97fb585b3a186aec\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"47337678fa2d8c99\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"bbf15d0cb8fd46b9\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"239232988a917c08\",\"/knowledge-medium/src/plugins/geo/query.js\":\"3ea4a17046326b71\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"7bb24fae741b0bf1\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"5a9bf3e5c31f6824\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"3cc309109b412f50\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"7f9f6f6f5c7487f2\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"d522306ed291ae45\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"f247a936dfb0a546\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"5a7a07ca79099cee\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"4d7791b2c3a6de50\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"ab1b2bb0bdc7b4c8\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"291fb3fce08b86a5\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"ae3ecbd2c714c39d\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"4e2cee2ffaead800\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"ef06d66c8cc8c048\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"14a260ce0c744b8d\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"f792a6ad9a51d750\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"012f0ce0661deaa8\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"e843897a3c65a616\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"2bb45f23d6403196\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"fecec26335a34c26\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"4e284dc0c79adc93\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"00636f3585478bee\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"a9f876aa694adbd2\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"83d58bc2b3bf3bde\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"182a21badbc9429a\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"374fb5ce891377be\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"49b2e44ba453cb96\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"8e39aef458de8b1d\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"09cc94d6ecb508b4\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"c23f788a4d0aaf72\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"b358fd745bffac94\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"815637702d505506\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"89973be85deb83a9\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"dd10e9fa5546a280\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4b59be245352ffa4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"ae999697a04716e1\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"a35d8ea0b8b98dcd\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"3345836dfb88c170\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"9e1a9560e82bbf24\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1b0a80a312b81b72\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"95ca34b287c4d5a9\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"df5a773bfa90ccce\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"1dab2b74becd3ac5\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"a2179d2c9fcdfd32\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"56bfa705932ddd9d\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"2cf5cebd60a5740b\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"354faf43da1171c8\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"e8c951acb1ce1c46\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"2ab2c312a6d96109\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"896a81bafe77f014\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"72334c6a650418dc\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"82bdc03c5669cac6\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"4aeccc74dc5dc04f\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"6bcc4a01058f345a\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"c2aa91be3c491111\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"f725b152ab6253fa\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"ed909ae0b63f25a1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"55540c53d4e984b1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"e9730b3a361da018\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"68cbf1a5d80e0eba\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"65744c937335233b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"c2089cbf4053ae14\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"3727d4cd49ad3b32\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"7f1c7b2da52908a1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"a01eb317ca5b0614\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"fafc96ae89cf7f6c\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"1a5732687e419c3a\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"565a730b6b9bb91d\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"35431125cbfe65cf\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8ab731d6f8cd5fe5\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"5453ee4b9687d4ab\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"cffcfc4ecb22742a\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"bce9cdfcce7fb4d9\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"2454dc825c4d167b\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"a22f5a371eede8b2\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"b093579bbfb815a5\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"fef8f879406d8418\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"1ae95655c8aed4f1\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"51fcb251f84080ed\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"8b2e6e42f75a6b67\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"96b41aca2c7de00a\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"038eb47d4427499b\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"e8698615c0d0e42a\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"33d3e90bcb1fe307\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"98a2c8d8e0e01cba\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"e3fd5014216cef11\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"1275a6167bfceee1\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"66e8510cd5d2cb13\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"1584b4f55fac87a9\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"07b6266e4b6506cd\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c25d8b6b6076a67a\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"943d1de8f0eeaba1\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"69d3c2958c753ee1\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"3026b6206618b052\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"9676480c64bc8d00\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"013fd9a013ddf86d\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"06dc6f7b3c7e3cac\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"b8bfaea999935385\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"2ee37476cf097ac5\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"d26269211788156c\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"d14f6d0fdc6d14dc\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"b97368dbf173f277\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"0f448b913fc0007c\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"a78804926bc20802\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"8e9b2cc2b1f5c4e1\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"aa8c552fa2c28302\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"eccf9fdfd435ce7a\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"1ec05d954d430f24\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"37464450af7d933a\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"c3c7bd8edd806c88\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"c1d495b7e72b365f\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"a94c85f97a81923e\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"f2c25b444a4f2326\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"5b7eb7f08c9735a3\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"10c8bf6ebf18f3b8\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"908294110c6a002f\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"6e5dd44b2783b08d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"1e7b9d727e4816ea\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"7214aaa05aee776f\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"aad3fd5f87384092\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"7cc5226fa9ed758e\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"6922a76d424448f7\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"3b05fcd6fab87d13\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"d1bd57281b2ee861\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"e97504a8a2fdf4e2\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"cd42b9f4f98b1aa7\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"10c4d152c07acd2c\",\"/knowledge-medium/src/plugins/recents/index.js\":\"c021f773e5fa7008\",\"/knowledge-medium/src/plugins/recents/target.js\":\"215eb3fbbbd29d94\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"b8d44ee9a61d818a\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"74e7902032dae35e\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"e11c42ec4cfcf1c3\",\"/knowledge-medium/src/plugins/references/index.js\":\"767a2f025c2d090f\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"8c5a662710b10ed9\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"2369f3551ea7e79e\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"bec0c03d224102c6\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"50ed3486057a1c70\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"7a7366370c9554a0\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"7b292b47fb9e32e4\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"bf52dab779841a2d\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"44efb2e95ad449ee\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"611a4e3335d49608\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"56cb26667e89a386\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"6c04015d2536e801\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"2206685a8d323a1e\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"681564f1a96a6071\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"b8d320ea99000ad7\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"4a6702f757d25548\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"ced1e8a21a61b014\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"1c9d9dee00e73c7d\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"6d045f9b8f310f21\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"deeb366f22403823\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"30f48a22a76be494\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"a1190dc778d0fae5\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"29efbe66ba108407\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"54d069420ed8671a\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"5da78d8e01cb980d\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"22cde37025a2e007\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"9dcfe16c6d3dada7\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"ee11d5ba948c109a\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"01935eb860459020\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"610773814d951973\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"b3e5714aa5930b25\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"22dbbb1fafae5e2e\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"ea3c074f122d1839\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"d11a5f1b48395311\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"131a6efa542085a2\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"e2e4954af963ba25\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"4b2a2e315c4dae75\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"4f7cdde21fa4db66\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"1b74e3934f3973cd\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"239a33f28f981650\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"e13fd4ad75e4d1e1\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"8af447105d98942c\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"3d1c892e904d84b0\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"36e4b775c6ad6091\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"1a787755f2ea7152\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"2815aa8fd3c7b919\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"aa2a032fe5d3f2a5\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"ed16b17b4d237bc7\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"ad4b97e3e7704d9a\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"c249a872f4edcfbe\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"b9623aa4d86b8583\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"a01ba5d1f49d7ffb\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"358f86d1ec432aea\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"c51b263d95e2d728\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"5d6ae82d0a06754f\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"1f282ac98f16ced7\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"4e139e5c1a21ada1\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"5db46f14030eb2a1\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"e7f31a26e327419b\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"7570f2c5e0bbff33\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"6c73b8ce5088eb28\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"6422f35d04122b31\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"a2a2ced8fa30c23a\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"0d55ee891d1c5af0\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"ea5c3e9c9153a11d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"3052d7a98aa53787\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"77dca2c63b9e01d6\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"fc90ab759a95cbf4\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"58481a0151365e8f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"308a04f1a2eeec77\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"2d23965507b33ef9\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4299c503ebe5c3bd\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"1b7d2400335d0e56\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"98f5c137a643115d\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"3d008f40b35499e8\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"81060a73b3005a65\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"4b74550d58f4ac9f\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"02383610bbc185fc\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"05e4f9ca599d5ab4\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"637f0d53644a70cb\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"69ab9d75678e1c5d\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"1fe23da2a961b610\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"a4344dc98a68bef0\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"4caca1c0b4f25e2d\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"9ca19aaf1e2716e0\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"ec764c23c71a2fb8\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"f13df4bff47036d1\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"7999cbef13e60162\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"c46743f45030ac66\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"4511ee993f100f52\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"c4fb8d9746ce8e2a\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"770fb83a1e16cdf5\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"97ec02365ffeb495\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"02032ad3beda61e6\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"5808be1064ef7229\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"d82c8505efc93dcc\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"3a03c3ba876007a5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"97897db3477ca346\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"f2946650110b596d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"fb7d85dace8da85f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"5a841411194f2318\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"e43914a45e54c915\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"cbaed2c1bf8c7b35\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"7fe572060231a033\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a2406721d6a9da08\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"4bc7cfa77ae664ef\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"98a9c1db179ed997\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"030a76559c966a5c\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"946881898d5c0953\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ceb559c9317725b3\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"347ff228dba77e9b\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"60ef449cd04c6e5c\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"fc22652623da5576\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"104a80cc3d36c79c\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"72fa096fcd3b9786\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"5fd6134b1475e156\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"c712ba21085b331a\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"b3cc065051a7f3a7\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"3ebdec48680fcc63\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"edc033ee7e1ca7b6\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"1710a720fb646801\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"8cb1c0f51479aa1d\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"0582598047ed10d0\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"2d014137c30a1c31\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"68bbf27a4bd24410\",\"/knowledge-medium/src/plugins/tables/index.js\":\"7d08a91894f699b7\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"099f07a635e4dfe5\",\"/knowledge-medium/src/plugins/tables/model.js\":\"5b297364d2bd1bc6\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"508e4bbb99b6b429\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"7e00e26350175ad0\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"cef1bd9e274189c9\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"bd6f6ccf55cb2e82\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"40facf2ee10df27c\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"296b2a98a3f6b275\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"cc4bcfc8dca50043\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"6514699531fbeffc\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"efd0faea9cc5ac5d\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"4332b5d019023c45\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"fc8d4c093c76ebc8\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"b936fe2fa49e2545\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"165aed0bf5b3fff9\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"a590ff79844682ce\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"9ddb197a5fde7dd8\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"e32860720313f7f7\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"11604d35cf380273\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"53f9c8e75af32445\",\"/knowledge-medium/src/plugins/todo/index.js\":\"ca759f62da92acb3\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"0216bdc5b38dbc4f\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"e66993d27697840c\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"aa44552fbf2c84d3\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"5c01e734d34771ba\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"8ab533fa694ab3ab\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"6fa1261b6844a032\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"8ccb2f08c710f755\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"03ec38577f4c08f0\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"4f5b02f89f27fd63\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3b39098c2c92fd7d\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"39ab95305dcf1994\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"0a547484676b624e\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"2b7d51e62d083246\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"49db74207c90ae07\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"b27af4f5c0e80f2a\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"1bd00484306836f2\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"c7808dbba559b2fa\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"e6c5e39a859db0cc\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"881501546fbad2b2\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"258a04d142c03df0\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"c09b0161f569107f\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"969e52546a844087\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"b730a432e549aff9\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"ea42cae66ff542e0\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"fe093207944232cb\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"ecc2f2b1a7abae72\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"3f81b17c3d6ed25c\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"4c4e52eba9b3b71a\",\"/knowledge-medium/src/registerServiceWorker.js\":\"8fb75a6e3540d078\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"f88e5afd5c445787\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"a8b3c0e0514bbf34\",\"/knowledge-medium/src/services/authStorage.js\":\"d04ab6e8e5507d8d\",\"/knowledge-medium/src/services/powersync.js\":\"bf826f59c42d89d8\",\"/knowledge-medium/src/services/supabase.js\":\"80c0f44cff7674c7\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"cbe453c3ba601822\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"5a50f942ef01565b\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"7dc607423dcad662\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"8577df70efb2c6ac\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"ad95fe2b9dfd9b5d\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"9a9071a9324ef5de\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"c7053bc2462a6551\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"36becf025692a60b\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"17a41c93003b741c\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"bc949d882c4b03a5\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"527d4cfca6a67d58\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"1d2b3d231f7ca6f9\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"9465e296068bfbd3\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"69ece48df6b129c2\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"76d23c76c6d4f292\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"864763b3e03406ab\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"73c0b60a962e75a1\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"bb8e8f46baac4246\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"db752592b36b30b5\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"f1d150543812e305\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"e7dd653337eb9444\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"f1e7b818d2bc2912\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"0e4b78d075f4310f\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"04fe8bdc3bafcbbe\",\"/knowledge-medium/src/shortcuts/types.js\":\"b87bfb1c251238a0\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"fb3a011ada195a4c\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"6365cd0b6f045550\",\"/knowledge-medium/src/shortcuts/utils.js\":\"2ef892a2345b1d8a\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"9d5d1807327e8243\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"02c5aa221f29be0b\",\"/knowledge-medium/src/sync/byteTransform.js\":\"8a4d418db6cd9e5e\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"3a544a3d2b77a87e\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"2922f2f2e3b82541\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"33afa903130c3b47\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"87571e7a19eb7720\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"4a3a97c6c70a6b0f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"a360550d5d5edfc6\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"6a18d1dee7670627\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"ab665801ca7a6379\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"2532569c313de087\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"970d9137fe874640\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"6ff0556cd3ad197d\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"79c232b704590f59\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"473836271c3f3a3b\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"bcb78145c0dbee4b\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"ec78f56f8b91e722\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"cb63b4dbf413de72\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"5d88e7a3c175618a\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f6e56d7cfc354d29\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"99acb63e85995722\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"3fd06f7f7144992b\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"44f2822e99c33efd\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"2d9097a1c7dee716\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"b93fcfef01ad2a5d\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"7445dfc849eea9d9\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"94caddc4907ac2a1\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"48d668840eb1294a\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"51c041d7f34e4917\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"4a3722740713927f\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"dcca1cfe37daaab2\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"3918317460af9af5\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"3f7884555bb61bca\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"70f2683dda76fb58\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"2b0c743de7e77a48\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"8ae08bf3d4456bbc\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"7e3e7333aad6eb02\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"e044a99798c466a9\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"5c8a65dd4ba6d5a7\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"8e5dadaf72a6c374\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"ce63d0d2c70b01b2\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e2a06f296cce2d10\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"568bdda555f1cbef\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"dd0108338f00c439\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"49378a165801e449\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"2454cdfa65bea062\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"b2e9a40646e3a031\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"88d4356c0e1b30cb\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"0999b9b8792edad2\",\"/knowledge-medium/src/sync/transform.js\":\"1c3a84711fb8cb34\",\"/knowledge-medium/src/themeBootDefaults.js\":\"2efcc615d38df8d7\",\"/knowledge-medium/src/types.js\":\"81b42ba239ff3e0d\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"7e38988b9655a979\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"83cc57cffe108018\",\"/knowledge-medium/src/utils/array.js\":\"26fad3dd12a40647\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"faa5b60f9a8b1e18\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"c8e244744a743f60\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"4ada279e57bd66d2\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"d4b71481e43630c0\",\"/knowledge-medium/src/utils/callbackSet.js\":\"be8c0d53817775f5\",\"/knowledge-medium/src/utils/clientId.js\":\"4721e961bb13e097\",\"/knowledge-medium/src/utils/codemirror.js\":\"1b375d8293c02d4c\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"3c0c47ff41583776\",\"/knowledge-medium/src/utils/copy.js\":\"545ab472a04272d3\",\"/knowledge-medium/src/utils/crc32.js\":\"527e07295160e7fc\",\"/knowledge-medium/src/utils/dailyPage.js\":\"ffc6f1f70d369453\",\"/knowledge-medium/src/utils/dbForensics.js\":\"ed59f29384af2693\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"574dca30f661495c\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"3c170028dd60dc3c\",\"/knowledge-medium/src/utils/dialogs.js\":\"1d252b44bac214f8\",\"/knowledge-medium/src/utils/dom.js\":\"15d7091c4e7ada3e\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"481625063858d9af\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"7750cb012c4c40fd\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"29b673565b8fe4fd\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"8467cb0475433ceb\",\"/knowledge-medium/src/utils/flipSlide.js\":\"18cc0d52092ae73b\",\"/knowledge-medium/src/utils/fnv1a.js\":\"0728c6138a6c066e\",\"/knowledge-medium/src/utils/formatBytes.js\":\"ca7d35517da93077\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"b3face38fd566a66\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"acb520b2178aa9f8\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"be97f0cfa9a07891\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"6fc4afb45a25fa0b\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"0b907173ba5c8da2\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"bce320d4809d39a5\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"f6d0cb64f94cda81\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"20fa74fe3e8e7f33\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"be777f4024697689\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"a832c2d10981271d\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"138c944db772bd3f\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"0defe1263cedf64e\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"7f4a6fa9971987c2\",\"/knowledge-medium/src/utils/markdownParser.js\":\"0f49139a5faff442\",\"/knowledge-medium/src/utils/memoize.js\":\"00956b0d7e738059\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"8d41a93965a08ca0\",\"/knowledge-medium/src/utils/nameList.js\":\"8dce255540f06048\",\"/knowledge-medium/src/utils/navigation.js\":\"659420ca4165322c\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"8e01ec61edaab26b\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"e1ae9676767f50c1\",\"/knowledge-medium/src/utils/panelClearance.js\":\"64b5034e535b5c36\",\"/knowledge-medium/src/utils/panelHistory.js\":\"481b752b3ca2f377\",\"/knowledge-medium/src/utils/panelLanes.js\":\"815bf7b070ce1435\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"4e981a656324ed4b\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f7d8721784a4a82d\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"65b6a34e95657815\",\"/knowledge-medium/src/utils/platform.js\":\"57ceaf044fa1d830\",\"/knowledge-medium/src/utils/pluralize.js\":\"df76de03b0c0f2a9\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"b623d8b77ccad50c\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"b6e64ceaaacec346\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"add26eda2640ecd0\",\"/knowledge-medium/src/utils/react.js\":\"224d0859c78f0f32\",\"/knowledge-medium/src/utils/relativeDate.js\":\"5e5367155e4c1ee1\",\"/knowledge-medium/src/utils/relativeTime.js\":\"2b5c8273adf54acc\",\"/knowledge-medium/src/utils/renderScope.js\":\"d7b8044b50d24740\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"a4651d778d9e4f45\",\"/knowledge-medium/src/utils/routing.js\":\"466c5107b1e366e3\",\"/knowledge-medium/src/utils/safeMode.js\":\"28e8c1635a7e7742\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"5b158f663498f7fc\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"84e2b9447372b167\",\"/knowledge-medium/src/utils/selection.js\":\"ad18973f1ed5670b\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"00e1ecd5fc02f12d\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"8377a4951a6a826e\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"5da2f5f3e62de92e\",\"/knowledge-medium/src/utils/state.js\":\"e0308ed67a0e9637\",\"/knowledge-medium/src/utils/string.js\":\"5a30ea5a89fe4134\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"54988d173b25831c\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"00eb2bacfc3d4dbe\",\"/knowledge-medium/src/utils/toast.js\":\"ba14a4009b252fff\",\"/knowledge-medium/src/utils/toggleStore.js\":\"d5cbd35f213daaf9\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"c6e5107b1ce35b1e\",\"/knowledge-medium/src/utils/userActivity.js\":\"b2e96b88b8741bdd\",\"/knowledge-medium/src/utils/viewTransition.js\":\"1cea22697e3c22f4\",\"/knowledge-medium/src/utils/viewport.js\":\"d8a4c0fbea8a1f1d\",\"/knowledge-medium/src/utils/webLock.js\":\"2f9cf38928560dc5\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"b086ce344656e6c6\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"602c7122c43f7893\",\"/knowledge-medium/src/utils/zipArchive.js\":\"262177f46fea2deb\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"c862442e16dbbe4b\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"0cebfde867267081\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"6a8dae80decc46aa\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"c02aaebeae3473bb\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"db7faaee3d3e3e5d\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"152ce1e3847d1bb5\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"2edc8ec4c4b0f1f7\",\"/knowledge-medium/src/vendor/react-dom.js\":\"7a32763c4dccd985\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"c0b31f83bcc7bd8f\",\"/knowledge-medium/src/vendor/react.js\":\"63abd7535f190877\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

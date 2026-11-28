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
		buildId: "dae6bcbac797-01128f53",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"e5b9329fd0ffdb6e\",\"/knowledge-medium/index.html\":\"e5b9329fd0ffdb6e\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/assets/FacadeVFS-DLOcWWwL.js\":\"850f219ddf073864\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CCl0iEyf.js\":\"ecd1e7572ee8d153\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-Be4CRYBm.js\":\"a633cf7f9b8d8a9a\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-FAfYH73i.js\":\"324fd1561032e314\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-eRnsqFqY.js\":\"48aacb1b399f245b\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"7883974b92d7d5b9\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-yWk54ani.js\":\"9ab0e61c1c5c42e4\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-Con1Z1Ef.js\":\"096bef330ba5142a\",\"/knowledge-medium/assets/MemoryVFS-B3TIXXid.js\":\"074188e1e97c44a2\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-RyUFW0t3.js\":\"8bd9a0b53e6f0ccf\",\"/knowledge-medium/chunks/FacadeVFS-D5alE_uj.js\":\"c8cc905c41950440\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-U1WYrOeU.js\":\"2520a6e15cf3117a\",\"/knowledge-medium/chunks/MemoryVFS-DfSa0deg.js\":\"68d426c390f5fb5b\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Ca0irXCS.js\":\"6e1eecf6fbf04c81\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-D009_eKt.js\":\"e185a5e089d039bf\",\"/knowledge-medium/chunks/Preview-pTpC6rX6.js\":\"9099ca5ded7acdc5\",\"/knowledge-medium/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/chunks/card-Dq5JyEGj.js\":\"35738a21c32a276a\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BkNlonSY.js\":\"ef83f09001be64f7\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-Bykypwce.js\":\"e9885c97e09e14a9\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-Cp0L_B1n.js\":\"9613a9c4b8d9116a\",\"/knowledge-medium/chunks/react-D5e92MvZ.js\":\"220f085ebb815c08\",\"/knowledge-medium/chunks/react-D6K6iAfc.js\":\"d8c4b0397a675f82\",\"/knowledge-medium/chunks/react-DdAW4l65.js\":\"e4d52e7af842a7fd\",\"/knowledge-medium/chunks/react-DeF4cSua.js\":\"2492ca27c3a4caef\",\"/knowledge-medium/chunks/react-Dp9J7EaW.js\":\"a8c0d4bf7d9f20d5\",\"/knowledge-medium/chunks/react-dE7NvUrq.js\":\"64cce64ae688905f\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-E6c5Tj7S.js\":\"9fcf01399f62df88\",\"/knowledge-medium/chunks/react-dom-server.browser.production-DbsEYlac.js\":\"c0335861a36af2f5\",\"/knowledge-medium/chunks/react-dom-server.edge.production-A4i0gFwE.js\":\"dcdcf260e47b1b92\",\"/knowledge-medium/chunks/react-fPOpKDGi.js\":\"8eca058efc06da4c\",\"/knowledge-medium/chunks/server.browser-Bi5rr3AO.js\":\"743843a68bb484cc\",\"/knowledge-medium/chunks/textarea-Cmci2DvH.js\":\"a0ee83e9aa923d8e\",\"/knowledge-medium/chunks/ui-BWHkl1Pb.js\":\"50362f695a71e343\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"3eeeb581c745d5be\",\"/knowledge-medium/src/appUpdate.js\":\"810d94eb931835ad\",\"/knowledge-medium/src/appVersion.js\":\"95f24d723e63fc32\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"f1da46ffa89c85b5\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"dfc2c33538b6082e\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"2a9df8fa95fedf50\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"40b25ca6b8639a26\",\"/knowledge-medium/src/components/BlockComponent.js\":\"64c73e28a5586701\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"d0ad2b23b6d64921\",\"/knowledge-medium/src/components/BlockEditor.js\":\"2670f5d42826d525\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"7294251a79e861c9\",\"/knowledge-medium/src/components/BlockProperties.js\":\"2f83710603ea6ee2\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"e31a44d9503b7f11\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"6c6c05a97e51f307\",\"/knowledge-medium/src/components/DividerHandle.js\":\"72e95de1dc9361d7\",\"/knowledge-medium/src/components/DraftEditor.js\":\"07a83de4b38af26f\",\"/knowledge-medium/src/components/GutterPill.js\":\"f1dcc0ce25c14a28\",\"/knowledge-medium/src/components/Header.js\":\"860a8b5356042c60\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"04fa3436cd7c1f8b\",\"/knowledge-medium/src/components/Login.js\":\"1aecc94a47f3f73a\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"4792de4d79100bd2\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"c21b8b9f990a87de\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"2d4d8b3702cba1d0\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a3fd1e04dae39914\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"b3d8830ae211e681\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"3ebbee0e73e09e6a\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"fd34cfcc2ac10d73\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"c6b1fea30d23ae2b\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"cbfd153fc48b9615\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"d4599c1b328ad18d\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"d34ce0ec2f035809\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"7a01a66afbff72c3\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"2de50dbf42b4bd79\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"08b1eae779298bc8\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"ebe98a00acc3b21b\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"8476d2303dab6e6a\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"bba2083759d1ec1b\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"dd94eb0d343eea9d\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"f4879b8d4f19c393\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"f0b5e95d89fc0e27\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"3253c2f94d403df8\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"2f83ce244cc2a60b\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"6f76a94408548a06\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"3e2eba74a0872c7c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"b3145666522916ab\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"676d5e44e88271d5\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"efea1262e9804d20\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"7263562c67a1597b\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"2b21274e8f876c01\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"32379ebc7e253d58\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"6d961325d8d936cb\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"59359802a850dd59\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"8916e4606562baeb\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"197be0108b5c7aad\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"a5688e3324000dd6\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"798c68155ae76726\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"17a86fffb40082cf\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"cc95455046378615\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"cc0d5beb5df90742\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"c1ebd1e72c483277\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"ab985911571a8988\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a4c9d2393e0cb186\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"bc36d437b283b3f0\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"fa672e0d10d9be6e\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"8ca7f7791dbf9bdf\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"4743363c749b2e78\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"6f9df596e291bb79\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"9e0e8c86ae33c24d\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"09cafcfdf1e1e663\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"4b689b5aa4695bd5\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"0a6f21762f1302c9\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"50987d7febef42f8\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"bfd3577b6ab75f1c\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"896f5d7269223bdd\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b7d241e90cbada45\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"cfd3d2f1c5adbc44\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"cb172e88dfadc89c\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"59e8978c91970a61\",\"/knowledge-medium/src/components/ui/button.js\":\"d21f99f6a0c57898\",\"/knowledge-medium/src/components/ui/card.js\":\"072cd8658350b4b4\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"686cc6639d600252\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"2538d6f9a6f33e6c\",\"/knowledge-medium/src/components/ui/command.js\":\"a12a391896e26c7e\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"dc6f44057a322cb3\",\"/knowledge-medium/src/components/ui/dialog.js\":\"fa6c0d22b9956413\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"df7e916bd04773b2\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"27735b518bae9143\",\"/knowledge-medium/src/components/ui/index.js\":\"e8156a1d221acd1e\",\"/knowledge-medium/src/components/ui/input.js\":\"74ba1a7f236a866b\",\"/knowledge-medium/src/components/ui/kbd.js\":\"e479ae839050b29c\",\"/knowledge-medium/src/components/ui/label.js\":\"7ce200bef3a391ee\",\"/knowledge-medium/src/components/ui/textarea.js\":\"0c1c0ef935b94284\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"9e27c23ef15e9d9c\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"9cc92b15d37f5bbb\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"d0a55a10fe34447c\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"b17e95ef44c409e1\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"3c9237fddfa5d1ae\",\"/knowledge-medium/src/components/util/error.js\":\"7afe962ceb542593\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"0cf08693f3ebb342\",\"/knowledge-medium/src/components/util/suspense.js\":\"4c92e19358885fba\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"00b5a4388ea57663\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"f934ba07d99f9590\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"7120cb898bbd6a3c\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"39b3fbec91dd2e1f\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"7f1c518d42326d08\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"9b5bd28b6cfd38ce\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"2242cb2a95d3ffad\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"7c19e86e7df5207b\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0697224347b70752\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"8f2fe54e1e33fa8f\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"06229303c5788ade\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"d620fac8b9731480\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"f344aca3920851ec\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"9f63d421c4e67511\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"736cc189c7a9004a\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"75e817897aef982c\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"e0431ec1c3a3d66e\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"5287775c56d8feb0\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"e7c8d82ad4d6d688\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"242bc0a9eead1dc1\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"0e63a1a17c7c0f81\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"edf1c7c12ab514ea\",\"/knowledge-medium/src/context/block.js\":\"c37f6aa2da1cdd5d\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"431f54f60933d0fb\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"b43002bff84ea069\",\"/knowledge-medium/src/context/repo.js\":\"8a4ff660e3dec2e7\",\"/knowledge-medium/src/data/aliasClaim.js\":\"b9efd8c86f05a767\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"0dce28dbaa7084b1\",\"/knowledge-medium/src/data/api/blockData.js\":\"968c4f6f4fc783e2\",\"/knowledge-medium/src/data/api/blockType.js\":\"b21db44790cbb7d8\",\"/knowledge-medium/src/data/api/changeScope.js\":\"9f698bc38e438b64\",\"/knowledge-medium/src/data/api/codecs.js\":\"8cd792704a0a6199\",\"/knowledge-medium/src/data/api/derivedData.js\":\"a2da97c06b2fef78\",\"/knowledge-medium/src/data/api/errors.js\":\"f10a65b80ef9978a\",\"/knowledge-medium/src/data/api/events.js\":\"03afbe766ca2b6f1\",\"/knowledge-medium/src/data/api/handle.js\":\"95c016aae42f92dd\",\"/knowledge-medium/src/data/api/index.js\":\"7be2e25f68d53d54\",\"/knowledge-medium/src/data/api/mutator.js\":\"593745608d82c64c\",\"/knowledge-medium/src/data/api/processor.js\":\"df9b2292a7128953\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"bb13b71e198a5c55\",\"/knowledge-medium/src/data/api/query.js\":\"2ce5ccad8a957246\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"589deecbece887eb\",\"/knowledge-medium/src/data/api/schema.js\":\"95c016aae42f92dd\",\"/knowledge-medium/src/data/api/tx.js\":\"95c016aae42f92dd\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"2c702a7cff4bb2e5\",\"/knowledge-medium/src/data/api/user.js\":\"f400ff6399b226bd\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"6afd66a7938dd70c\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"0df11a3f25982a10\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"8e005a23768e19a2\",\"/knowledge-medium/src/data/block.js\":\"762f124def1acd99\",\"/knowledge-medium/src/data/blockCache.js\":\"95d73ac111126fea\",\"/knowledge-medium/src/data/blockId.js\":\"9d4e107ad5ce56e9\",\"/knowledge-medium/src/data/blockLiveness.js\":\"71033cecce49ee3c\",\"/knowledge-medium/src/data/blockMerge.js\":\"6687c9bbf7a77089\",\"/knowledge-medium/src/data/blockSchema.js\":\"f2e3fe1147c884c8\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"d7705cb89a395129\",\"/knowledge-medium/src/data/blockTypes.js\":\"d68a783e092b7e88\",\"/knowledge-medium/src/data/childrenView.js\":\"fbb75bf201f2c9bf\",\"/knowledge-medium/src/data/clientContext.js\":\"9a9b09b55cba17f0\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"895f7016c366837f\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"98b88e5281625afe\",\"/knowledge-medium/src/data/derivedIds.js\":\"d23c1e0d90d727d1\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"6dafbdeded8ccc64\",\"/knowledge-medium/src/data/facetBridge.js\":\"cc86c89ad9012892\",\"/knowledge-medium/src/data/facets.js\":\"027b4292795add6e\",\"/knowledge-medium/src/data/globalState.js\":\"ac4cb29da2668164\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"924bd9b732f5d898\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"7da1f637448e04c6\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"b3205d6e11722d4c\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"3cea80dd97840374\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"d60fa79b3b9ba254\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"b6c60503f603f934\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"633e617eead8ca74\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"58b5af3917755a50\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"068550023f577f1a\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"95c799be6ef2a6dc\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"ead595e664740fad\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"b2f832996a1301f0\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"32e3bc930265e89e\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"9470ddc5540f8de7\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"ee9c0e659333039a\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"77c2a70b674ee986\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"ac7c57d51b3e8882\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"d41c3fb60a290ffd\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"312b94888d3deeb3\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"d37ba10e495f7a42\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"3ba7fcfac292ca75\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"ab595b734cfc4416\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"af97b9eac13730c1\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"0fb02843f16b7092\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"bc344603458df3f6\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"2b181b96724e6d86\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"b6c2c3d308809713\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"f47335ae20b1caac\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"f0479f26d92618ec\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"83bf508f4d27b0e8\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"e1d5cc0bacd446fd\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"de477169b95335b1\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"c81db7e9d02e0263\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"c1a93b377baed7d4\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"8e051cb64de045c6\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"b6b1084e9429b059\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"f757e685d92ab740\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"71c9ada4109a3226\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"42627d137eca9ec7\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"1a91128f4c8b6da6\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"91cf7faaabea3066\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"bdb9d516b132e140\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"1353b8898fe3ef3b\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"15e57e29e09e31a8\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"230fae09e148d315\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"b68af8495ebd6ed2\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"e45cba8cd180b9d6\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"4b89de134c2d4a2b\",\"/knowledge-medium/src/data/invalidation.js\":\"aa1edbb59b11572b\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"5e88303e73cb4988\",\"/knowledge-medium/src/data/kernelPage.js\":\"21dbc1e9fe119645\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"6d90417527e4c667\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"0698c282860923bb\",\"/knowledge-medium/src/data/localDbStorage.js\":\"20ee09259e721655\",\"/knowledge-medium/src/data/localDbVfs.js\":\"8fd39add6db88cb6\",\"/knowledge-medium/src/data/localSchema.js\":\"3fdec0df7a79237e\",\"/knowledge-medium/src/data/maintenance.js\":\"04a903dd746701c2\",\"/knowledge-medium/src/data/mergeProperties.js\":\"f8b8542c7d3a2c5d\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"5c58a1ecb1c033c7\",\"/knowledge-medium/src/data/migrationsPage.js\":\"ac42c0ad581bd317\",\"/knowledge-medium/src/data/mutators.js\":\"5e070618ba9c2094\",\"/knowledge-medium/src/data/orderKey.js\":\"cfead20492b52e8a\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"608e587b12cb27bc\",\"/knowledge-medium/src/data/outlineSurface.js\":\"30d003fe9f77dcc6\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"32acc531143bd5da\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"fa59a29650599971\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"67c014928295c6b6\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"8a4dee239ac43b3e\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"bf5517c3d7f42764\",\"/knowledge-medium/src/data/properties.js\":\"f2732e5e3a9e2031\",\"/knowledge-medium/src/data/propertiesPage.js\":\"750900c29579f699\",\"/knowledge-medium/src/data/propertyChildren.js\":\"cc65c3b8ee4cb834\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"2cc921fea016f1bd\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"9e1d04460418efea\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"617b378e8e1af5d1\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"f60c19b7479567d9\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"4320f8ec8299c7ae\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"4418d64d693df242\",\"/knowledge-medium/src/data/propertySeeds.js\":\"b072d278533a35f5\",\"/knowledge-medium/src/data/recentsPage.js\":\"80a12f83527f2ee9\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c0bc6f081f3bb346\",\"/knowledge-medium/src/data/referenceBlock.js\":\"62ff6b35c64bcc1e\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"f4628658b0586767\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"9aac58aa3b517a23\",\"/knowledge-medium/src/data/repo.js\":\"f23f121066d65ebf\",\"/knowledge-medium/src/data/repoProvider.js\":\"d89a8eda59b50fb2\",\"/knowledge-medium/src/data/rowProperty.js\":\"02c71bd041ddd80a\",\"/knowledge-medium/src/data/searchFilter.js\":\"f9d04283f1f54a1a\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"e596c97ebc9f7785\",\"/knowledge-medium/src/data/stateBlocks.js\":\"e19d15a10f3e5abe\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"868984e6693d7ff6\",\"/knowledge-medium/src/data/structuralInsert.js\":\"83adbe3f1a3e7a89\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"c8fd3946da3abdc4\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"3e9f4e63fb5ce81f\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"28502c638880bf29\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"a92d775a9d4d60d8\",\"/knowledge-medium/src/data/targets.js\":\"78029712cb442ac8\",\"/knowledge-medium/src/data/typeColors.js\":\"e29dc00348b2c3a2\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"43295618a5af958b\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"3ee4604bdba2a3c6\",\"/knowledge-medium/src/data/typeExtraction.js\":\"5f64ba003b5685d4\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"2200bd2592e7c1f7\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"8177295edfbcc629\",\"/knowledge-medium/src/data/typeSeeds.js\":\"2cfae2f709cd2c2d\",\"/knowledge-medium/src/data/typeTagger.js\":\"8fc6542e37234e6d\",\"/knowledge-medium/src/data/typedRecords.js\":\"7ab7404e60309b5d\",\"/knowledge-medium/src/data/typesPage.js\":\"211880d8c2a8f033\",\"/knowledge-medium/src/data/userPrefs.js\":\"c820e7c3f63d1d4a\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f580836fe71409f4\",\"/knowledge-medium/src/data/userTypesService.js\":\"4f33bdc2bd86c7a6\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"654ffd331decb633\",\"/knowledge-medium/src/data/visibleChildren.js\":\"6eec2ae9509c4986\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"f2b2ac7dd3c710ca\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"e953f125098f4554\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"f6cd66bd2e434170\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"114f433e1eb032f3\",\"/knowledge-medium/src/data/workspaces.js\":\"0e16a1b258e4fecd\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"6acbcfe55f2dd565\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"072818dfee9c6202\",\"/knowledge-medium/src/editor/atTrigger.js\":\"4a86fc6cd96afbe3\",\"/knowledge-medium/src/editor/autocomplete.js\":\"e587feb8a205e90c\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"35e777e468dc8204\",\"/knowledge-medium/src/editor/contentFlush.js\":\"21f67544c0199a8e\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"6494b4d4abfd8454\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"c1fec80c6b3b50c8\",\"/knowledge-medium/src/editor/insertImage.js\":\"0025c70a9d9399a6\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"1cbf7b2a1b3db7f0\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"61280e64a875f1ac\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"ecc1c22482a8d66a\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"28345fa260cbdace\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"c2455f4d7efc15f7\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"17bac7317977461b\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"97cd81fbdcb464b0\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"2885a963ec85787e\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"3bc5387d736950cd\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f3f2cd7129024aba\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"632c2c64e4ae0851\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"54cb4edb14e98206\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"ea7d178fba0d27fc\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"993efd67264be520\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"8a4494ace41d9650\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"5fcca58e8184359a\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"b0a5d9c59246e6ca\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"e6037c63ff02dd59\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"f82aff3eab704c64\",\"/knowledge-medium/src/extensions/core.js\":\"ca2e4ef4512ae567\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"870653e38ef3f42b\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"ccd13fcbf2e7fb39\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"a63e7e0fcdcc44bd\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"d5f70278a2416224\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"38bee20c46703d1d\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"c19b44ca36eae36d\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"d8def21b9a7b4ba0\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"c255a74c505af04b\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"681082769631c73d\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"ccc6f555f880ea2e\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"d101ae35152f1162\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"c6d3298ad6dfaf62\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"66363f7581982e92\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"6a4889d57d8e2ebb\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"8c188487b97c8ed4\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"0ff6778d490fd3aa\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"6563e19a02ccb939\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"4817bd4abd07d124\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"a4775f15d9d47eba\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"3e1cbc2bb7952850\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"3ed824e3ffab65b4\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"0a3d843e8452d50e\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"3998e70c790d716a\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"d03875a169ac68b4\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"7147a077c386e7dc\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"8a4e270c8bfecc51\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"700e56eea498e030\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"31db466308604d09\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"369436fc1772b477\",\"/knowledge-medium/src/facets/facet.js\":\"c7960679b0e04c73\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"6d0766eef1a83932\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"016db1e17f603e04\",\"/knowledge-medium/src/facets/togglable.js\":\"a47d5e8c8d1986da\",\"/knowledge-medium/src/facets/variantFacet.js\":\"2bf1b1b406644e27\",\"/knowledge-medium/src/facets/verbFacet.js\":\"c3f51c294601ee1c\",\"/knowledge-medium/src/hooks/block.js\":\"64bd3d6919093678\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"5d8b9f7fc9e1dcb1\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"a7e9e2052521dab7\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"18914a500f7ce186\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"2a7df5c29137e770\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"f57c55edcf6d5f53\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"ae1525b1bfd48b51\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"b13811ddcc45b0dc\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"cf528dd12d3b5985\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"75b8751941621722\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"c272671561716201\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"025e45d0683ab9b6\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"f4a82cba78f1e0a7\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"d5eb925443bb342e\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"0cf432a6745f7e64\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"9fe9014ee1416317\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"4559bc89882653b0\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"bc5f37841de7f38d\",\"/knowledge-medium/src/lib/utils.js\":\"cff460790adaeb3f\",\"/knowledge-medium/src/main.js\":\"b88ec0b9200c68b8\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"614f81dcc9a1c52c\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"cc8435b468ff78a0\",\"/knowledge-medium/src/markdown/context.js\":\"13d489c021be1efe\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"c99b222d059e5472\",\"/knowledge-medium/src/markdown/extensions.js\":\"9f795221dec96bb5\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"b9e90c27f7892dde\",\"/knowledge-medium/src/minimal-editor.js\":\"47b7b2edf4ffaea1\",\"/knowledge-medium/src/paste/armedCut.js\":\"0c422e885dd14529\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"65230dfcaed4428d\",\"/knowledge-medium/src/paste/clipboard.js\":\"f1b1ccf7f737fc9a\",\"/knowledge-medium/src/paste/decision.js\":\"09e46977d5a30740\",\"/knowledge-medium/src/paste/operations.js\":\"44192d79bd5ec744\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"fc741ef36eec38c0\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"62ec72a4879b614a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"d07b9c33b9f266d0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"7e5af65e5d448a72\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"554f1e63a9dcfe78\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"721c9fb6b8999622\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"e04512ba21107213\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"68cda8f06e37680d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"d9fb877237e02a95\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"fceb845a307048a0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"06fc495b3a058157\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"22109a8ba6d40c7d\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"82f05c64dd782a3a\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d51caeac6713f7d2\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"0f4a7e0aa615a0d8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"197d93efd4b0f323\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"fd09273a7911adbb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"50b4ce210923ae3b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"da2f8c2b0c51669a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"c2203d1eeb9b4640\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"585da65a431d6fa5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"dcbc39d967d25d78\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"02e23e86f21cc5fa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"157dc2b00594f221\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"407d4ecea03926fb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"8ba79b1b5dde7762\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"eb2b9f413a7fd0fa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"c6069bfba44cd5f7\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"298d9e5828beaebe\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"53db6074cad625c9\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"c14d5e8bb6c6b5e1\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"076d13d17ee61cf1\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"1e79fc11e2dbc71f\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"ac2d1e580a079d44\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"407a8a022bf8a31b\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"698402da2d428c45\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"f85e3184eb80974a\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"3cc6dc8a4fa110f8\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"19634646545a6b52\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"427dcbd2baaa9c7b\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"19687e4d27323312\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"44b48ac3ecdcdf3d\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"621eb2b7fb9de881\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"995390bdfdd56b3a\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"c5715a987d38c3ca\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"fcd27cce1cfc035a\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"c317536191b101ca\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"6ea9c938be122691\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"0580a6e2621d73ac\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"686615a727a0b917\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"c92ca5847d045b69\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"d41e007e084a9833\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"3d6e09629db386d7\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"f6a7ac3d5be1761e\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"fbcdb779e245b40e\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"94ae0cbffe4581bd\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"1c78e972b4d0a8e9\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"59c3b57451141352\",\"/knowledge-medium/src/plugins/alias/index.js\":\"62e666562f80184f\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"86b47535367d7076\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"dfd14e7f96b2b67d\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"c958be4d652d7308\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"bb2c30c9c3303f91\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"6d33881ba13cc915\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"a8287528a73fc372\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"0fe8c951ccc717e7\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"7ebe2889163ed32c\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"6c1715d697642b6c\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"e91f53ea803d2cf2\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"47ac575f30d5bde4\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"47b777c63e1702b7\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"98ce0a9df9323fb2\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"a5c8d636a1e406f5\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"4b0bc466d293781d\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"c654dbd92267e500\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"f87bc2bd662c3343\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"8b0149a3ec296138\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"a2a4072d793e3a59\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"23f1e5db640a0667\",\"/knowledge-medium/src/plugins/annotations/ownThreadPicker.js\":\"afead2385db733c7\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"ff92164cf7c8251e\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"66a9abfb846341a8\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"ba2bfa421c081be9\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"5061eedd6095b13a\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"3a57ed8480a92245\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"952892c16ad8b11f\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"22f32629d2828020\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"46a3129f0ba535ad\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"48c6052f4feb7e2e\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"9b15b09ed01bcaae\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"017ba2b3f5016e4c\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"6deb026c00dad50a\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"5383bbbcdbc5fcaf\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"3088f8bd673816a1\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"dae97d54198ae1e3\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"a4a9eef463057c13\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"e2707c238e50dbda\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"59703bb5ca9ffdae\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"6fde5e117409bdce\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"655e1fff5e0f64ff\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"4a5903c1cd256503\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"37199029d88ce1d1\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"d535cc96808131f7\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"64b0258ad3d44a50\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"27cacb780a881ef6\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"6ba8aeeaf2e6f554\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"cf82677ad0fc6c4e\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"bf08c69f314a4de3\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"167877e9d4038c34\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"27f7b00e16e75fe7\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"23f5eb24a7ab8a26\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"486bbaf955b06750\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"abc5b9d5fab1f4b9\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"cfb139c859354146\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"d3f054e70d12ff75\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ec4b58489df21986\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"12d9bfa17e212b3b\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"985d2b9416be7b93\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"f5373773e9bbe1fb\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"cb73b71f917d2eca\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"6471098eed89aca6\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"cfa91d5e77bf65ae\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"edb1ac39863a1c9a\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"9edacca5518815e2\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"daab99e5efa1fc9b\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"85495da0398dcc0b\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"5569a34a2d4f8cac\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"9b6b75d3168c7417\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"fb6e65e5d8ec3a8f\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"98739d7617fbc930\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"da340ce05b1f14fd\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"b5fe33ef65b3f7c2\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"ca1c27dc9173efca\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"3eeb648b8bb215c4\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"f94d8ca5ef2beb14\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"4e3eddb3a981ee81\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"95020258b92993e4\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"d22934178635df93\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"a81d7b60066da37d\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"763ed5a9819873e1\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"80342a33ea78c5f5\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"314bb49c44f77ee1\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"f8c41a2b6e93a8f2\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"8b5bd9d99aef773e\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"ba93db933d4cef7e\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"c5e0dd1a12ec0262\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"50f4fc1bc5fec0ea\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"73d57cac71519424\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"93d52e8c8544f196\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"f1713f120d7a39f4\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"fd6f60b606301689\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"3a4e87de1b391429\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"527d2fa4f05ce2b3\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"60cb3b6c73acdb42\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"5d2b8fed3a10232c\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"f424eb12050da525\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"0db10d882eec5419\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"74ff1dc80eb4429b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"28b645c3f80cd507\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"5a7285f2575fc2d3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"a9df70c381c7634a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"a2a7a0cc33af87d2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"25a76199a06477f0\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"8f208b99ff7a49b8\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"6d3909e158fc1b16\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"b72ddb39fbd6fd66\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"0d078f4802b0a47c\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"9dbf3a51f410abee\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"4a70a1ebb02dfc41\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"ced09e32d47df8b1\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"bedc1793cb033439\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"52bdb402b48f3b1f\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"8b42d986a7529684\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"63b4c5a954457c29\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"77e67ad1d5f23476\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"c2f16424c61022cd\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"fe619fd8cc40d27a\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"e78851b036c1173a\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"a1595c5998e3c8d2\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"5967979f7e0ec3a4\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"67f768e44f0d54ce\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"0f45c3ba657e745b\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"293afa6944395340\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"af39973284ab46f4\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"1bd1ce4b24d8ffbc\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"5f21a3eee64e3c12\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"8db5cee3dc026ed0\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"3835b3a1a317f958\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"56221a0080b89732\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"dfeaddc551c68444\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"1e051b1bc7f1bc0e\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"b07899a0f00c2f49\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"130a04e411f61400\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"ce6c00df8cd79359\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"d2d6d0895a7253dc\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"b9b9154c34246f79\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"f06c7569961b9361\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"795df6cbca753053\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"ca8ade4641ae9101\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"f469e5e555b85989\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"9e716847717f0ae7\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c16613d4bb315797\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"c1d5dba7291e19e2\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"3af5ad3c27a72abd\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"09f2139e40fffcf6\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"ab10fe4566421b9d\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"d3ac235691c75ee7\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"7364cdb3c4eb26f2\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"47b09a245d39c0e3\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"09a7b51b985d0f94\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"7af6659d1c7af0bc\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"40892a2247828c80\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"a10fb22cb606ac75\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"097a53e1b56a93c9\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"b9fe22b1bbce6b17\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"bb0bf95d9fc7a2f5\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"9afaabe340b3b2f1\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"26b4f240b84aa057\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"67c4b3d84055f502\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"825cd5780865676c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"6ff847f237fccd26\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"0d3ccda8fe4357ea\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"c622ef3f80987285\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"298b18fb64e311ee\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"f1b234d7d0777381\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"b6009063a44a6b1c\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"4a77fb844d4f2183\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"c6a1b9f80b80a400\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"fe5991c3a9bc1734\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"ab6777c0bd742d3f\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"698b00cbf09d1124\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"184251eb8fbeeb15\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"b0b934c0f60470d6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"cd36893e82bf8d42\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"a07364eaf41e9ba8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"b4d2df45af9d75c3\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"259985c4ea86ef1d\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"99c7d8625808faf9\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"ad3a85814a24d6b4\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"7406f6eda194a6e8\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"c22289a165c996d4\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"268374a8d9d534b8\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"0cba95ff396d4efc\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"a5fc70f0afe68f3b\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"0aefd3a0a51232cf\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"5db8b09fac322990\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"99c393c1b20d8ad9\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"e447fc280f86701a\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"1a330f290fb2587f\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"b9fa236c66eba9d8\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"d9e664d02c7d442a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"1f9a3ccca181f420\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"1eaa5942d72627d0\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"386ff1f56b596eba\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"819dfa971c1de309\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"656cbf574f2e8fec\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"ace555fce3fe43f0\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"a224b4b9bccd9318\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"76d00e14a77e981d\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"5b278a85ada69801\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"d4f65369e47cfe9b\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"fad5ed40f408639c\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"fc1f18a4a95b55fd\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"29eeaffcc454d1f7\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"53f253b21c2a1b2b\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"319f85a75838a840\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"21426246d65e07ec\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"a635548da06b635e\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"347933c8ebf2c111\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"437fbc3f0f46e9d7\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"82b9f56173127665\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"11e41786d8f8ac0f\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"da1644c3eb5c97be\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"9f7b16251bb5269f\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"bb2c2f7786c812c4\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"b5d7afadbc975506\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5b4409ecb6388e6d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"f2d3202c31f2937d\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"21e30084b6170d0b\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"b86def533fe86c1e\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"e4e163208f9daafa\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"a97231cabb5e546a\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"6bf4534fe1dbc882\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"6d2fd93c0ea73a4b\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"c8f1be4a69400358\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"90c3f2b500922560\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"13e6db06c16d0c00\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"209b1858b655dab7\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"d3e86c7b8f3783f0\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"f08dc98ba9166384\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"dafcaf262c123f12\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"28a39eefb6b478c0\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"55b7771c6ccfdd9f\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"66bfcb73e7f6cca3\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"a6458e9c2818206d\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"9d819e602767f656\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"1a4df6997cb2cebb\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"6b266a368f316b03\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"cb557473a4d2e1a7\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"631f6ee5898b71e6\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"0aa3889b144fc0ba\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"a77ca73b2c10d13d\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"a9df1c0aba40043f\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"5b261934799e291b\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"a2d4514503ad9d47\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"092ba617b532fea8\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"fee74c6e7c101b9c\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"8a9a889bad2f13ec\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"9a61b8d16ed2b6df\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"6a8e695c84678b30\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"5cacb9e7c4e05066\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"17e63e01bee45ac9\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"a698683ae33ae6b1\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"d35409c1e0844334\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"24fa64721fedb104\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"cc6ddbcff217d4ac\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"fb32e5eca3998a52\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"008b26d88bd553a8\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"abed61b3d1fba580\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"a5463f68a6e2d67e\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"04d48b3185aa1d50\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"e498e9b276a599e2\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"5a73faa180ea54ce\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"7beff3b9f3b4fead\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"de275630a11f7782\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"1aba031dc833dbdc\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"b2b6f6e9ba7f4681\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"14563fc96351e590\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"9df536efa8dc62ed\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"6ba0b2b1d78ae1d8\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"667fd97dc5c67a62\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"756e15936b621fe4\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"b109a6d6c7dc9509\",\"/knowledge-medium/src/plugins/geo/index.js\":\"eac9b315769b87f4\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"c8109c256a8450f4\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"73bfb36dec2585fa\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"abdc782f82fe4724\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"8c58d6c15cad7f5b\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"88fcec34f08a0ed5\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"b48a723bfaa6837f\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"a68d75cc0d1ae066\",\"/knowledge-medium/src/plugins/geo/query.js\":\"c84e05ff9826099a\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"4b6309a62c76bc5f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"3a4d2ce3c56e9a8f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"8fd646d847915bcb\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"9ae90225c490d747\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"27fabfed2ebc4810\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"83135619e1f3d642\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"419f71e41e459b57\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"e202471d81181278\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"1909b81cc4e0361c\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"253c2c83167f6a3e\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"2a5a66a267ab5f21\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"4f4fbe480c4e6915\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"1ccc1041856d206e\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"4c1736ab2f264798\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"f625b1f6f83b834a\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"f43a74429fec6d74\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"81bcba85b226a2d9\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"730ef684dd00a119\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"0f21980b7b8cecc8\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"ae4984d3137981d9\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"f0154067e05b9585\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"9baf584579ddd3de\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"5a052cc0184908d4\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"7ea8463d107075d1\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"aac7bf7146b9a7b2\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"795cf86cf865e9a7\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"78d185e689b88426\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"e3789840668c3ca5\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"e1c1ab46be3f6c3a\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"bf23fc8409182309\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"38afc921e17df0f6\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"b8f126e2b511ef42\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"fd2be8690451b834\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4124bc8fc7ba9446\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"bd679c39a25cdace\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"b29ac269c14c14e9\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"f5187fd0631eb8b8\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"d40d1c4b8ee6a7d0\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"3a6f49e72c2ec564\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"5e39968c4ae3ac18\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"e69fd75337624f96\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"2d177c4506ce2aaf\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"04eaedd27e3b1dce\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"b790660c45d4d98e\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"88083d3735aea4b1\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"650209bfa1eb8f39\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"5f1ee9c812069367\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"54da3c8408a1f89c\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"acd78a1ad9e6ffbc\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"210b2f048c98e3f1\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"62f8208c5c51049e\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"98556403b92c3c13\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"b596fcbb485a69ac\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"e9f1005527930b92\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"9465272ac711f34c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"1e7decb3e2a3decf\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"7c7c084147e23f95\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"4c22a847c6758462\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"cace1d36ee231ded\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"679b3e64ba854284\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"16f35689a00ca1a1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"2c226f810bc6c5dd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"63e89f3222e5b0c6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"37fc9933789738d8\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"21079626d6c8d453\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"40347944c9da966e\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"c3bb09bc04f4cb41\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"091b0cb8646c9269\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"395a46a3ae7fc482\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"e73f6f562f90cf52\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"afcfbefc89b4b59f\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"74cfe9562b077e42\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"5c320cef444b3897\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"631796a53ddd2a7f\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"2896fe8e66cf6b55\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"d63aec21b30cbab2\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"00b53e912fc113f0\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"e413bf6fbbbaf7fe\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"9b78b39a86dbc1d9\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"e5f51af1bf0fabea\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b72264c9e89c0a45\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"4b4e58a8c85e3a89\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"d23fbf8acbd91a55\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"651c451bd0dad65a\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"6f07b157e6a0a8fc\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c4e321d34b5f37b5\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"c7efa194f36d5455\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"a2f6656a1a9ee365\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"c84563920f08ad52\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"70cf4ce1297cf91b\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"136acd039b728c4e\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"aa0002caf80d12b6\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"08efec682675a92f\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"23d6a5655df6c65d\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"97e264d55f7d5c8a\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"9ba0430ab7be5556\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"2e94741153802249\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"bcf691c7be5ddd52\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"74b6ce98da9ee31b\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"153cefe5a407bb32\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"2407ad27f6cedde8\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"299cb50a304dbd15\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"fbb2c637f93b2299\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"697da8c992443847\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"46894d093dec5516\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"828d00ef2a1a5c8b\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"497d7744182331c4\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"669c1b6a3f698d51\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"ffaadad9ee122170\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"535109898405f395\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"014c5056a8781230\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"26fd4bf04d69bb0a\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"f438af7e4a6778d2\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"c5292f8ced3382c8\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"2389c7f266e54f00\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"34ac0069ed474cf1\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"6a53f9455e88bb97\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"655021fc9d905601\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"f96100545212ee88\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"88f39896555ce919\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6e1161538c294c9d\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"b9193d5780204878\",\"/knowledge-medium/src/plugins/recents/index.js\":\"e0372f5cf3504c71\",\"/knowledge-medium/src/plugins/recents/target.js\":\"8f9c9e68b37dfe5d\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"84246d457bfa601d\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"061942910dc15c4e\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"5772593184b90018\",\"/knowledge-medium/src/plugins/references/index.js\":\"fb1b857f0b8c24b4\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"cd850d39385f9a3b\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"44ad11a3d3e4620e\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"839697a5c9cc63c6\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"14c93934b51323d8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"27a5c357c5d22630\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"b177e1a689d2bca6\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"49cad2c1b1f24068\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"1c0af18696d33cc2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"b444e11ce551e8f2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"e38a5e64bca43d22\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"6ad82eb75c445c45\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"a1159938f3025039\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"c236217d6c0cf938\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"5e3cd7d61eb4d01b\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"091f50013280c5bb\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"339f9ce4b3048535\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"d0814296b312fb27\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"d23dd8be8bc80b1b\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"31ad4b43f2724529\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"bbc7915652fdf709\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"6c6cf4d63281dba1\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"6d1f261eb471cb5a\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"1ff2f6c7f33a0dcc\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"0488c4ca3f60b592\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"5afb34841d7b4e30\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"a835cfbb3a2e2d0c\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"4cce64154bfed46a\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"60cdb5a21412d6b5\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"f372ad7825313fa8\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"379534d96db7c9bb\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"b5cbe8d97f7f3add\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"6d189f505c233184\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"898fd1b71964ce1a\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"fc6bf6e48f92a08d\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"d3018dc623c9ff8a\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"0d723c40e0df6742\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"d8c0b89724b41f02\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"d3901a316e3de726\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"8a45c80871fe14a0\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"cda163a620b5289a\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"14aa6ee223d14ddc\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"f11dbaec00dbbdc6\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"0d2dae2f4f380f54\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"d74e766d4b2eb31e\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"3d45a917439c725a\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"59e79a56353ed607\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"9bef5b74f5d44511\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"5c733e2ca31f82c2\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"a47a0db8d0e46b27\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"fcbde2b50bf62f93\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"73a8508b52c3f2a1\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"a8d6fa276bc2b346\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"7eb0cb3d2540951b\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"90b48da2a3be9a1c\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"f933e2f6efb10b22\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"5302ce080e8adedd\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"aba8b6d74d02baed\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"78275d318e102ff3\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"e26fd3835c6ca4d3\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"387250df6bd13440\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"6278f11dd0d5062e\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"5f184712809a4a2b\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"a01028375e303e23\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"a74ee39b624de782\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"9f6db17a049b1cfb\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"77ebb22586b33fd0\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"a35c0e0fed055429\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"51205e71ad000a68\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"771ef71afb0d433e\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"90cba358dbc3e34e\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"728943b1a03b4e4d\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f5649fe3924018e8\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"6dc47f01f797e077\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"bd9947e2db8c11f4\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"fb9121f41db9d27b\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"9acc84bd43f5bb45\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"f0a6e399e9f09e60\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"19a3f76494d7cff8\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"b8af30a6dd0da466\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"774405cb2395ca69\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"fc6fcb7cdd437bf4\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"b0b846ed07d13163\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"a86d9de62253a4db\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"8b3e7036ede5f2fb\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"3fab87cdc5f040ba\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"2b9667e62f6c431c\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"ad619e25bbaf1f9b\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"11ec2a83ea91413b\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"7430478fec6f4ab0\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"6fedac29ea8b1f3c\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"bed2a606360d4619\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"b3d14fa703f5c1f1\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"699d785cb5073c8b\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"da2e8a6d57011634\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"9382520ad3f5fdc3\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"0b6285a1ec9431df\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"4e3df865a3f6ac19\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"6479606ad729222c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"a1dcd61a08c791b4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"576ba5d8f674d475\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"6833fa55f533ccd2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"51e27ceb875c2b6d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"62f385d305b2cd9e\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"997f5ab2e8def0b2\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"9e14dd725815c35f\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"7321de05fd3f8429\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"8d401493f0eb972a\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"fbba2e83b357222f\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"caca116ed5e63971\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"921770c5014db40a\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"af86a977dd583f3c\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"0b36e6778a6d85c3\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"81d89cffd3bdb644\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"bb51d9267b84fc49\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"42cf82b3dd55a6c8\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d9c7ca4d482d461c\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"5ed142f7b239293a\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"3a1660ac877cc7e2\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"162e883118c0ace9\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"1afeb97b334c7652\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"049dc4072dd7e826\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"63999fae273714d7\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"ce08eae03749be3c\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"36064be143e36efc\",\"/knowledge-medium/src/plugins/tables/index.js\":\"fafdca86abec981e\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"6044a44b8beab361\",\"/knowledge-medium/src/plugins/tables/model.js\":\"1a2635179d24e60e\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"619e6dfcd6a1a736\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"9d5ab5e2b8cb136b\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"c04bb8b216e7e8b8\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"06f13117992a437f\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"a7beda99cb937964\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"9803d154e701ca93\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"0b4c36a3a2958b54\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"cbc050d28bf95da5\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"469a0293944abfb4\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"90b7f437a38d6953\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"22457888a8bb27b4\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"b618eb5d55eb3e21\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"4acc861f07b12ae0\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"76f8729b1c2147e1\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"6d79ae4a50150a67\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"149c7974405a27b2\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"67033a275dcf91d5\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"d1ba6e73e3067019\",\"/knowledge-medium/src/plugins/todo/index.js\":\"c9f9f2e74af1c8ff\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"e9b739f20d56593f\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"70b64c5625645885\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"3397d342ece30b0c\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"c722035e1933b2ac\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"a7bb249c62a400bb\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"6612cae2518e4618\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"ea2a3678ecda3db6\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"98a13a81b0a11a24\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"3eb5683e811634ed\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"e77cccbc54801efc\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"35e0d33c1fa75c17\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"10fc7f3c01d136fe\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"d080b1ce006f53df\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"12f33f65ef50aada\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"3fc3e4a4be616145\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"0293ca54073f21fc\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"c6cc31704201e3ab\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"53271d06e923b412\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"264afea95250c7f7\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"8a2f7fee885b1e2b\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"dd9ea5c1340ee7ec\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"4a8911bcec284810\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"9f8b88a6f5bbb15a\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"437a02f9102a39a1\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"d5843189939d2b66\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"c06479059b31af5b\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"7a6e54af6e9cb60f\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"c21573b8b04ef7f8\",\"/knowledge-medium/src/registerServiceWorker.js\":\"7855354e36c4235d\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"56c47e14970c4a8c\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"8431662c28834426\",\"/knowledge-medium/src/services/authStorage.js\":\"c0ac9a3f29995b14\",\"/knowledge-medium/src/services/powersync.js\":\"689cd0a0ebdab905\",\"/knowledge-medium/src/services/supabase.js\":\"0e6d4307434743d1\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"f68c3ca936e58a91\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"bb54bcb5c03b02d6\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"020409b5773796c2\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"7fce9e60ac59bf0d\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"a2f5653e48efca0f\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"178b9e7fe7ff1d48\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"1beb3f7ede81ff64\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"bde2eaa61a88cbd1\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"9b3b416c8b537096\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"f7e16dc5d5933c67\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"cd1add7b7e215dc3\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"d061dfddd0fb7e02\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"09d5b6543046c719\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"31d024264b022ef3\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"74fbfa721b3aa6f9\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"e557f317789aad5a\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"0624e6a57f983f0b\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"5aab9bc3f13bd6fe\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"11d6112ec34588b3\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"4552ec7f842e508e\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"88e13355b4ae3bb4\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"8468448ade8c0695\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"04762f01ba9c9ae5\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"a8308ac0b0241104\",\"/knowledge-medium/src/shortcuts/types.js\":\"516db7f2ae81da9b\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"e6528480782eecd2\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"d631048bc860c2dc\",\"/knowledge-medium/src/shortcuts/utils.js\":\"db2eceaa904e2d4b\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"2d7d5251bed04e20\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"e947947fc41e2507\",\"/knowledge-medium/src/sync/byteTransform.js\":\"e515f0558ee0a4c5\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"79bca94cc2537304\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"73cefa2dbf8d68ff\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"e3b10a403d9d59ee\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"7851c6790209db8a\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"1d00d3066f86879e\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"6c73c8a55e259864\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"fca61b24200bb219\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"769bfa8a7b1ed80a\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"017afbbf07cb94ad\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"0ba288ec70030bd4\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"3ac350a0964d50b9\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"f7c78fab14cf243f\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"a19d98cd735d0116\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"7e8c0cce06f5c889\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"6c1fcda07027acf5\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"fbcc26d4ac0f5ef7\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"2ebeb9cfe2023bce\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"f0fcf32a1a396da5\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"5276b3158fab4ce0\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"223de1f504cb6070\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"3f066eb7d66fe2f2\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"da477b9ee567b932\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"ae1594ddc97d4aef\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"8627bdceb214fcc4\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"df0cb9af62b9f4ca\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"cf43a41c6efa3a7f\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"1d17a6c02fbc3589\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"9f21615c7ba416ef\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"c7692d52ad38b442\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"f82d48434df4478b\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"fe175740275fbb67\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"be9f66206406b3ef\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"c7b7f2a7840d2fcc\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"ef2b19200df96240\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"7cc5543e6736d9c8\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"50b02b30809d6e14\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"83089b7f4380f46e\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"b1b0c804c5158ee1\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"ddca3ac2b436bcfc\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b40d21180261623c\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"cf40c9fefb7ee855\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"6876a7794bfafe1c\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"48f6919d218f567d\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"88680fdeff9c6dc1\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"5815653871ee93d3\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"4b741461b1626b8e\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"e3477388aca3cc1c\",\"/knowledge-medium/src/sync/transform.js\":\"671ea3358b3dbc09\",\"/knowledge-medium/src/themeBootDefaults.js\":\"f68b85fa71144d1a\",\"/knowledge-medium/src/types.js\":\"36bb0945ef09c22d\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"6ea73277978e2d4a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"e3571c8f9b72d35d\",\"/knowledge-medium/src/utils/array.js\":\"0bc5de4056f14c15\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"2c05a476a992411e\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"a65e1c6a2deaa28d\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"533d944340274f27\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"4971d7243004c78d\",\"/knowledge-medium/src/utils/callbackSet.js\":\"bb7ea755296e47b7\",\"/knowledge-medium/src/utils/clientId.js\":\"6ea2e82ea61f81cc\",\"/knowledge-medium/src/utils/codemirror.js\":\"0f98ffb9f9f1af9e\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"d30e7fc39db91a3d\",\"/knowledge-medium/src/utils/copy.js\":\"eb21b4417550b2e8\",\"/knowledge-medium/src/utils/dailyPage.js\":\"42ab6c8918a1ddb2\",\"/knowledge-medium/src/utils/dbForensics.js\":\"2fbc466732dc3f16\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"38a4eeb90b58d8e4\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"eee431ec413a3f05\",\"/knowledge-medium/src/utils/dialogs.js\":\"1ed76eaae2b4e1f6\",\"/knowledge-medium/src/utils/dom.js\":\"48e30d7896c91fbe\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"c2b9901fd750f324\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"a42dc76faa0807c1\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"49f5f6b68df6e922\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"a1075339a854aef2\",\"/knowledge-medium/src/utils/flipSlide.js\":\"2e1326a9f4769fe3\",\"/knowledge-medium/src/utils/fnv1a.js\":\"fe01811dd7b79de4\",\"/knowledge-medium/src/utils/formatBytes.js\":\"1bb1168cc94e72b3\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"01e9e9d01450ef1b\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"0636f9d9d704d0b0\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"73ea8bffdfbce28c\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"9dd0ad3a01384ed9\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"2196aa02281092e9\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"9e81787138e66776\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"6acac017f99f4bf2\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"b60a4cf18be2812a\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"2d26eff6832b4b6b\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"b526592fbc1f3119\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"2c033380fbc0cd85\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"caa3195980fff273\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"ec2b913f5b792aab\",\"/knowledge-medium/src/utils/markdownParser.js\":\"f64841a3808cda2e\",\"/knowledge-medium/src/utils/memoize.js\":\"9c675b6d3746bcf4\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"96f0c136661e8723\",\"/knowledge-medium/src/utils/nameList.js\":\"90b82d1e4980bf8e\",\"/knowledge-medium/src/utils/navigation.js\":\"4d350234cc08f7af\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"f17d7a36b2481fc6\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"c80f65181d1b7c01\",\"/knowledge-medium/src/utils/panelClearance.js\":\"fe8277d4a2ea8f5c\",\"/knowledge-medium/src/utils/panelHistory.js\":\"9230380a8fe1c352\",\"/knowledge-medium/src/utils/panelLanes.js\":\"ca4bb3f52e24aa1a\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"91aa1a40b0840206\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"d330bad5f0bb5972\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"d91112b764530bcf\",\"/knowledge-medium/src/utils/platform.js\":\"af191e3ae66d40df\",\"/knowledge-medium/src/utils/pluralize.js\":\"af14f9a4af5b60fe\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"edb33e0003d36f7f\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"64b401fff35be768\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"cd7dac1d71446e31\",\"/knowledge-medium/src/utils/react.js\":\"53b8d6a5d5acdac9\",\"/knowledge-medium/src/utils/relativeDate.js\":\"2d79707472b579a2\",\"/knowledge-medium/src/utils/relativeTime.js\":\"4d69109d7faeaa4c\",\"/knowledge-medium/src/utils/renderScope.js\":\"4539243bfb4f31de\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"1cd57a8156af66be\",\"/knowledge-medium/src/utils/routing.js\":\"6dacab42fd9d301d\",\"/knowledge-medium/src/utils/safeMode.js\":\"6b43e48d7fc69fb2\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"eca2777426fe4e04\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"823786a89ff8b74e\",\"/knowledge-medium/src/utils/selection.js\":\"8f98137726c14c7f\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"24044810b086776b\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"08e65f1cf414bf65\",\"/knowledge-medium/src/utils/state.js\":\"606fc01d67f53449\",\"/knowledge-medium/src/utils/string.js\":\"c38b4c8e057f26c3\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"63ff152e8cd50eee\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"056a5f863abedff2\",\"/knowledge-medium/src/utils/toast.js\":\"43b747c472d9aca1\",\"/knowledge-medium/src/utils/toggleStore.js\":\"d0fc837f7897f3f8\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"0d08a3453f0a2826\",\"/knowledge-medium/src/utils/userActivity.js\":\"7e80b18bc47abcd4\",\"/knowledge-medium/src/utils/viewTransition.js\":\"b8c270987518a172\",\"/knowledge-medium/src/utils/viewport.js\":\"b9647ef19c21eb95\",\"/knowledge-medium/src/utils/webLock.js\":\"30a250987a766eae\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"6c910f861584cd31\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"45f7aa7179494a1c\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"f5765c23d05ea8af\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"cf7cfb07d182102c\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"16a4794cf9ce65f4\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"4d01f25c1faea65a\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"39adbebf1b4fd548\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"637932fcdaedc7e3\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"c57a6ee3d568dff5\",\"/knowledge-medium/src/vendor/react-dom.js\":\"155bed7487ca6b86\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"aa9b8523ed4b56a6\",\"/knowledge-medium/src/vendor/react.js\":\"bd65700ae82b9a03\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

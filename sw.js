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
		buildId: "f9a7f0285ec7-6656069a",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"54a297ed54a6dc12\",\"/knowledge-medium/index.html\":\"54a297ed54a6dc12\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DMmI7E1Q.js\":\"2ab718dd461e18ef\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"c49359b1f1c1de23\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-t9JuQypQ.js\":\"c2a825802af7ccfc\",\"/knowledge-medium/chunks/FacadeVFS-bd8ML94K.js\":\"eecc60738e2c9b1d\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-D6y5_QTD.js\":\"cb50c7d154da2b83\",\"/knowledge-medium/chunks/MemoryVFS-CWxVmQar.js\":\"a02867497999a1ce\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BbZhzTm6.js\":\"c6821f6e2f8e38f4\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DJbhjqX6.js\":\"9d7adea816e875fa\",\"/knowledge-medium/chunks/Preview-B4FqekBC.js\":\"40be28af09846e0d\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-6vrarqeS.js\":\"a7f4ef2f141ccde0\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-BDoZfLdD.js\":\"d58d2c52961d97e4\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-fIM9wpW3.js\":\"e7295cb67e32563a\",\"/knowledge-medium/chunks/freezeExtensionImports-_UxU7BO5.js\":\"3b343283c77f700b\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BLS9bRaz.js\":\"c1577f9e28ef605f\",\"/knowledge-medium/chunks/react-BLtGco_9.js\":\"5c2e4ba3d13301d1\",\"/knowledge-medium/chunks/react-BZW52ECI.js\":\"31b9b18d7d62b642\",\"/knowledge-medium/chunks/react-CErsh91Y.js\":\"e62f9f3a40a6d34c\",\"/knowledge-medium/chunks/react-CagaaNKT.js\":\"a8b4ff9f8455050a\",\"/knowledge-medium/chunks/react-ChrYWzfL.js\":\"e92d82e3ffccb4bf\",\"/knowledge-medium/chunks/react-Cu5rgUeV.js\":\"019063589f5d3b8a\",\"/knowledge-medium/chunks/react-D2ZFDJd4.js\":\"3b0babb3d356ed79\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CLOaFJ_p.js\":\"d7f638c70baa2e5c\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CED6gm1x.js\":\"1ffa1551c1c54b5c\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CZoRoFUX.js\":\"fb489ca7dc90689f\",\"/knowledge-medium/chunks/server.browser-L9moyyZU.js\":\"aa2e34d13c9ad547\",\"/knowledge-medium/chunks/textarea-BaWQIwPV.js\":\"fd7fd54c7184128e\",\"/knowledge-medium/chunks/ui-DRh9dXCE.js\":\"7fc5e37e946435db\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"40535ec5f0c73837\",\"/knowledge-medium/src/appUpdate.js\":\"5227018ccad4588a\",\"/knowledge-medium/src/appVersion.js\":\"5da37fe023f274c7\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"337ca16d42a20daa\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"bca2f0e60453066f\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"f095c1ee7085fd5e\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"3dd324dc8ae52531\",\"/knowledge-medium/src/components/BlockComponent.js\":\"fdc606ff6aa9b406\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"b659d83ecf2751ea\",\"/knowledge-medium/src/components/BlockEditor.js\":\"67f77455001ce7b7\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"a0bafd89b6e84c06\",\"/knowledge-medium/src/components/BlockProperties.js\":\"ce0cdc8475d6cd8e\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"951767a3e777f2be\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"b93678d318d68e05\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"ba181a0ef08f1d65\",\"/knowledge-medium/src/components/DividerHandle.js\":\"421a3ee1dd2565b3\",\"/knowledge-medium/src/components/DraftEditor.js\":\"1c55a672f5c1f5b1\",\"/knowledge-medium/src/components/GutterPill.js\":\"cda4c4c461ce0c57\",\"/knowledge-medium/src/components/Header.js\":\"b922aab9e27488b0\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"8cab0e4c7d2fe159\",\"/knowledge-medium/src/components/Login.js\":\"c5f035a8438a3d89\",\"/knowledge-medium/src/components/SourceReview.js\":\"624a053a6bc9050d\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"9121d3da54c80838\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"c2ddfe72f952b9f8\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"be42b2766d6cad44\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"11ed3bc5b440eba7\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"25c7c1f9451b0a0a\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"221ccc23cebda708\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"026b5891a45e3742\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"b7c37a259f462794\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"06418850f3d36d2b\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"fa71819ce2d90848\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"14825e2f8b76e023\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"9a15d0d1823a16f1\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"0a26656e4a580462\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"9da415dc406a7db2\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"6e8b3603180dfd7d\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"515be794d3ebb088\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"dc4fcb2afe68fe6d\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"21c8e18bcf49c94a\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"69dbdf63d1cfa471\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"107e85caea2fd518\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"7e9865906b2f58ad\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"6b5320461a29e1fd\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"87e42385b8bdffd1\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"825207975b054399\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"c04c443d87342a14\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"b49d920ca6e982e6\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"14804ad9b8a9cb38\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"fa87460959117571\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"1bf5bae7b64de932\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"bfe9ed38d3ae08b0\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"b6bed7231583161c\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"c2d2910aaffab4a8\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"037b8ec447ba302c\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"ef620b93fe2725c7\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"c73d72bb57a2f621\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"2feb7ec203edb58c\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"c1598270c2f520b5\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"795d4ed8a4f70c20\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"b3ffd17436ffacef\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"d251e6b39a6ee479\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"385a157b2e1f1387\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"1de96b728ba35fe1\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"80ea0e34d27e0bc6\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"26b0556300f29938\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"622d826f7bf842d2\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"2e40c50650df5c90\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"22970762e0f3666a\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"89896bd87b9b2d52\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"993bc1aba6e8f786\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"8dfc62833d524149\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f2c40ad34008bbf8\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"6d22c77cd8f5bcda\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"51b4b2a49824dbe4\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"c3684726c13204af\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"a31331d40df0b2fc\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"a37cfbbd54e7f629\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"6358a8b5fcd40928\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"35690ed5ecd50d2f\",\"/knowledge-medium/src/components/ui/button.js\":\"86d96b9effe09b6c\",\"/knowledge-medium/src/components/ui/card.js\":\"8ed8ca8e140151fe\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"8e100808ea739fab\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"9de65c0716b304e8\",\"/knowledge-medium/src/components/ui/command.js\":\"631f03a6ff95068d\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"61d4989053d019f3\",\"/knowledge-medium/src/components/ui/dialog.js\":\"d47d7c44903dfaa5\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"e8f2ace7c838c64c\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"f7f94474f6dd7b59\",\"/knowledge-medium/src/components/ui/index.js\":\"87cea64e03f16fec\",\"/knowledge-medium/src/components/ui/input.js\":\"cb91817754afca4e\",\"/knowledge-medium/src/components/ui/kbd.js\":\"e37d1b270513e415\",\"/knowledge-medium/src/components/ui/label.js\":\"8918fd21037f9d52\",\"/knowledge-medium/src/components/ui/textarea.js\":\"08fcd99e7fe6d5de\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"0970060da948d163\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"e1d6e1012481a178\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"e20d57fbb30f5bbf\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"3d442863dea5faa9\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"5fb5e6c43bef0e61\",\"/knowledge-medium/src/components/util/error.js\":\"83dfc29f1346a8ad\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"c9a1f929237c1b1e\",\"/knowledge-medium/src/components/util/suspense.js\":\"12299b3da13903d8\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"326bb83ab5e1a45c\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"4fa027159af9ba65\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"24b14edfe15651bf\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"193e69cc525a027f\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"2b035d77bc082128\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"27e17eb231411395\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"1c3da9b45a121f4a\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"e145ddd8cbbcec7e\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"770a5f9773e86bc5\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"549d31506b00df8c\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"963fcdc188c653fa\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"6749d92f8381054a\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"a22fa72380a9110a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"2695a5b09a01fcbb\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"af6238785be15bc9\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"c2342c27f091e6e3\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"1d83cb6ae5026883\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"cb61eead8e5896d5\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"4c9cf189775defbb\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"a95adbdf371f1402\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"7f00859ca36986d1\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"af37e7051345b0f8\",\"/knowledge-medium/src/context/block.js\":\"a631504abc7551fe\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"a1a6f7dd6cda8cdc\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"3039e65103d4518f\",\"/knowledge-medium/src/context/repo.js\":\"b1c0c7a4dad746de\",\"/knowledge-medium/src/data/aliasClaim.js\":\"3d50c3c50dbd822b\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"dbbc799af908f123\",\"/knowledge-medium/src/data/api/blockData.js\":\"bb46bc320aac5a36\",\"/knowledge-medium/src/data/api/blockType.js\":\"0170fc1fca63ea13\",\"/knowledge-medium/src/data/api/changeScope.js\":\"737bafcf5b516a39\",\"/knowledge-medium/src/data/api/codecs.js\":\"fddd28b74e7522a2\",\"/knowledge-medium/src/data/api/derivedData.js\":\"44eb071e875c2888\",\"/knowledge-medium/src/data/api/errors.js\":\"d6f90392e3189141\",\"/knowledge-medium/src/data/api/events.js\":\"1118a2d6173efbb2\",\"/knowledge-medium/src/data/api/handle.js\":\"04f967c5fdb795a8\",\"/knowledge-medium/src/data/api/index.js\":\"10a7f9acd7116893\",\"/knowledge-medium/src/data/api/mutator.js\":\"d314e7a43dc5bb6e\",\"/knowledge-medium/src/data/api/processor.js\":\"9d130c172023b201\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"4164d6ca15da6007\",\"/knowledge-medium/src/data/api/query.js\":\"f72371fed9836324\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"e7f10806c92ebbf0\",\"/knowledge-medium/src/data/api/schema.js\":\"04f967c5fdb795a8\",\"/knowledge-medium/src/data/api/tx.js\":\"04f967c5fdb795a8\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"75bf44c4997cc482\",\"/knowledge-medium/src/data/api/user.js\":\"207305d860895f9a\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"eb51f51538d667b6\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"7d790f968ab97f40\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"22e27a808d8d5a9b\",\"/knowledge-medium/src/data/block.js\":\"9d9be711e65b9b22\",\"/knowledge-medium/src/data/blockCache.js\":\"0380f9f3a38e91fe\",\"/knowledge-medium/src/data/blockId.js\":\"1458f7eae418e875\",\"/knowledge-medium/src/data/blockLiveness.js\":\"927aa42150392e5b\",\"/knowledge-medium/src/data/blockMerge.js\":\"34d064f687570cd0\",\"/knowledge-medium/src/data/blockSchema.js\":\"0de21aa38913dec6\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"1f973ceed91929da\",\"/knowledge-medium/src/data/blockTypes.js\":\"5c68cf43163979bd\",\"/knowledge-medium/src/data/childrenView.js\":\"d7d80b7d1cc4aff9\",\"/knowledge-medium/src/data/clientContext.js\":\"d6ecfc49ed2ee42e\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"492edf2b71881301\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"f14ef9e1f892f3c4\",\"/knowledge-medium/src/data/derivedIds.js\":\"c7a31c39642e3b30\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"31f25d6f1f1496d7\",\"/knowledge-medium/src/data/facetBridge.js\":\"4ce6a1cb6ea6f3b1\",\"/knowledge-medium/src/data/facets.js\":\"8be9c2b89e213ce1\",\"/knowledge-medium/src/data/globalState.js\":\"fdd200e5ed5ed50d\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"4b1a9f5b5f701661\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"96f755f9b619474e\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"91da62ce519a4c12\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"8f0f6909a08d4a8b\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"e26555223a4153b2\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"a44ed8f68135ee9e\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"de0bf6a1ad63f293\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"0a20b35db99331a0\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"624f8da02bedecb0\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"8605e5430d9d499a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"3c8318604f27c7c3\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"caa076e14f729103\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"78e21a4c980a054c\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"b29dc1cf86cecf76\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"462683d8d4893a57\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"50b8b9b31b20186a\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"6843b43df7dae018\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"5b247d00d799f8d3\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"c83ca92ced4256c3\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"5d6c11d49c27c8d2\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"e17970822a23328f\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"7d1d1f8e4a26ec37\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"644fbbca09b57da1\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"1fab6da11db22bd4\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"4cbcb41a21bef722\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"5eb7e5a717466dd1\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"badc20911311619c\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"4642266892c80e64\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"e83d930cc8747bde\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"621b2646c77995e7\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"067b527ad48afd0d\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"af61bed24dc9a0d7\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"c59be74085f81fc5\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"1775d7fd6d0fe35a\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"b4e25b18fdd39153\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"1a9493fa596c729c\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"63a44ad34f50c4e4\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"01a501b80dd0727e\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"67016038e3666045\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"365f1f0a59bf8ea2\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"53998f59fb53cc19\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"a630f847b31d94b4\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"06168ebef9c35097\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"c3bc38d49aea0dd5\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"0b841131d4e8f4c1\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"a8057eee80f9c2fc\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"f6b1b198a966418e\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"0dba9f58925eeb4b\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"4d6b30522daeb81b\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"7dcf76e7fa8d4c30\",\"/knowledge-medium/src/data/invalidation.js\":\"1759afb3c8795972\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"bd971b14112f950c\",\"/knowledge-medium/src/data/kernelPage.js\":\"c43761fa954890c4\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"cf4ded1dd0ee41ca\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"b2892e7ece063c31\",\"/knowledge-medium/src/data/localDbStorage.js\":\"d9c5afdf041233fa\",\"/knowledge-medium/src/data/localDbVfs.js\":\"21a0cfc2e62acac4\",\"/knowledge-medium/src/data/localSchema.js\":\"ed2b8047b2028141\",\"/knowledge-medium/src/data/maintenance.js\":\"27e516bda77a1555\",\"/knowledge-medium/src/data/mergeProperties.js\":\"205fe19f85af870a\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"d0b9434f8226dbbd\",\"/knowledge-medium/src/data/migrationsPage.js\":\"c525e7faea6ba185\",\"/knowledge-medium/src/data/mutators.js\":\"991e95b961de1aae\",\"/knowledge-medium/src/data/orderKey.js\":\"c080e66174669b78\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"ce25a12c6faaa993\",\"/knowledge-medium/src/data/outlineSurface.js\":\"3e36f5d76eabd66c\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"05b5ce413192b437\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"2f2cdf550579d526\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"e2ad3fb853b344fc\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"016e57e4fd7c2f16\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"193c0732b00ca718\",\"/knowledge-medium/src/data/properties.js\":\"32cf37dd5e08a30b\",\"/knowledge-medium/src/data/propertiesPage.js\":\"4c61c9ce15169d90\",\"/knowledge-medium/src/data/propertyChildren.js\":\"bad4e2381d36ac0c\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"d4aeafc427b7c952\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"5c7897e9728e3e89\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"1099b49c4ffb1cc2\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"26562a50de232ddb\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"11d4568dead455c1\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"bf886590c602e1ce\",\"/knowledge-medium/src/data/propertySeeds.js\":\"f82cece3eb0dd59a\",\"/knowledge-medium/src/data/recentsPage.js\":\"b199e2fc01333ed1\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"915b94908b30184a\",\"/knowledge-medium/src/data/referenceBlock.js\":\"e11db93c05b06965\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"461ad8d969aae9a2\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"4405c517d65b04e8\",\"/knowledge-medium/src/data/repo.js\":\"340414f54975bafc\",\"/knowledge-medium/src/data/repoProvider.js\":\"cf7db3435fe2c009\",\"/knowledge-medium/src/data/rowProperty.js\":\"1db13a1d5a9af7ad\",\"/knowledge-medium/src/data/searchFilter.js\":\"40cbc027ccc4478c\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"a9ba305c9deae587\",\"/knowledge-medium/src/data/stateBlocks.js\":\"db0c3da63272286a\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"ed9de80750acd9cf\",\"/knowledge-medium/src/data/structuralInsert.js\":\"59ff213a6203bfc7\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"e32925d3084dde90\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"41028b345edd29b2\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"b19188cb58e9e3f6\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"826da427b8131042\",\"/knowledge-medium/src/data/targets.js\":\"04d2093fadf2ef1e\",\"/knowledge-medium/src/data/typeColors.js\":\"e67960ffee436014\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"03b29df43a44ff0a\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"d0913d9fff502468\",\"/knowledge-medium/src/data/typeExtraction.js\":\"b9cc38a8340dd8cb\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"3546175ccecca454\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"778343f987218d61\",\"/knowledge-medium/src/data/typeSeeds.js\":\"5c7f393d3bce5912\",\"/knowledge-medium/src/data/typeTagger.js\":\"d3ecfe994d947379\",\"/knowledge-medium/src/data/typedRecords.js\":\"99a59e53fd995dc7\",\"/knowledge-medium/src/data/typesPage.js\":\"dfba85ff7a7fb8aa\",\"/knowledge-medium/src/data/userPrefs.js\":\"8601f378ade11e58\",\"/knowledge-medium/src/data/userSchemasService.js\":\"8878fe56efde6d6b\",\"/knowledge-medium/src/data/userTypesService.js\":\"46fec1389b728596\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"959184417d66dbcd\",\"/knowledge-medium/src/data/visibleChildren.js\":\"2245fe2b34553ad4\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"62eb71c2dce1892e\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"1bf64d97b7a274a5\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"a1c7d693aacce665\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"bb9e80b0911fb2eb\",\"/knowledge-medium/src/data/workspaces.js\":\"f1321ee9785eecaf\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"263ee0ace2d09290\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"fe4acf547f1cc9cd\",\"/knowledge-medium/src/editor/atTrigger.js\":\"d6af83fbbd9e07a6\",\"/knowledge-medium/src/editor/autocomplete.js\":\"b977bf98dac13662\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"06643e55d0cd8ce0\",\"/knowledge-medium/src/editor/contentFlush.js\":\"75e9657f24f0580e\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"2d1ba92410bfda01\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"c400aec64bef59b6\",\"/knowledge-medium/src/editor/insertImage.js\":\"d24860903cc434a0\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"6905f2bc5a6870fd\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"607152937bd4dfea\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"6fd118710b039c56\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"76a9ecef1b6ab0e6\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"05f4cff278928078\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"22b5546fdfed5410\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"694cea4fde054cc4\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"3f4b1b40a4dc0c8e\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"d09079b671bf3ca2\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"93267d39eb704bf7\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"75b30a91f980d124\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"b9a4cac6ee9cc801\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"190fa9ba3552b972\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"31437d418a67b7fa\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"67e27f767e615e61\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"78061bf831c7a18f\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"4bbc683058ac4ba8\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"37ee51b386bb228c\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"a32c9aae8f221dbb\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"56dacfab24d8a4f2\",\"/knowledge-medium/src/extensions/core.js\":\"c94efd17c53b639d\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"bead073c2afbc283\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"efbbae1b47180025\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"232738529f2aaf05\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"43d4e32275b9beec\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"d425d27cdbb08646\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"4c4df5d2919d56d4\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"5be78b6d48e39fc4\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"44c09ff58d8adfd2\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"0239f493cda58229\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"807f031520150aeb\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"53da5a96012d2c12\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"4321e769990f17ec\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"67bca9daf2aa404e\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"59cdd8938191024b\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"3b2c04ce89d10581\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"70260e937f1c8124\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"f0616f749f417360\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"e4d90e0e6651eb7f\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"4b277b50c35b22d7\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"5964a9f7a58783dc\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"5ee1102123162a6f\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"f3eb3ebbd92f01cf\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"10e475e1e1b64c2a\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"4f75f0e4bb42ae99\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"0c0acd1348f036a7\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"3a9ba852727a8d6d\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"d198b60a99c2186c\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"935c9cc703321e18\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"a3e0aabe0b3f275b\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"27e13dcd8e18908e\",\"/knowledge-medium/src/facets/facet.js\":\"2644fcb86a285926\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"78520c5adbc3459e\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"8a8ae03004889cb6\",\"/knowledge-medium/src/facets/togglable.js\":\"607af6f9e5a5cf3a\",\"/knowledge-medium/src/facets/variantFacet.js\":\"e411685efb0df04d\",\"/knowledge-medium/src/facets/verbFacet.js\":\"d4fbbdf39aaaa3d2\",\"/knowledge-medium/src/hooks/block.js\":\"8c45d640f47b3eae\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"15ec86aea94d49db\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"2272aff3dac3efd2\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"4820b3743aec5835\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"96af878c4c30226a\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"d682c9f9b9d54bd0\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"6103fb6af87f1082\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"bb592780e54ebfcf\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"20ae5cb4a08c5c88\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"26f8b79a234315a1\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2a606ba6dd71dfc5\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"e1d9ab7dbbaf6fc9\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"3c399c7b3c55235f\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"ba7223a28bd84e89\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"df79592818516ba0\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"fa8e696194592240\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"ad58821c3cbf5b7e\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"9fd9f7e104a5c838\",\"/knowledge-medium/src/lib/utils.js\":\"cc4801704697a528\",\"/knowledge-medium/src/main.js\":\"382d2d2b433c022b\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"5558caffb57b4a10\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"a584dcb3c8c58059\",\"/knowledge-medium/src/markdown/context.js\":\"874d2d0121cc2d4b\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"af23007a6e70edf0\",\"/knowledge-medium/src/markdown/extensions.js\":\"de9cf8d6a08e5a10\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"25de1f7fede4bedc\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"005f9045f6c87405\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"8adc6a97c7347ed7\",\"/knowledge-medium/src/minimal-editor.js\":\"3ced5df1dc864cca\",\"/knowledge-medium/src/paste/armedCut.js\":\"72252f186d063df2\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"4c5370b7a0c1d03d\",\"/knowledge-medium/src/paste/clipboard.js\":\"e208cdcae9211e0d\",\"/knowledge-medium/src/paste/decision.js\":\"53142dd5caa380d7\",\"/knowledge-medium/src/paste/operations.js\":\"70f5373221bfda2e\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"56fa14cc0ffbbe62\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"963aafaa69030580\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"f98da14fab7a1bda\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"8ea37061c6fa4e28\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"12b7efcc1152b58e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"576ca020d3a5de60\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"547eeee0660f94a1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"37cc525b42a7c01d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"0f17329b1d0de946\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"3f083638199a9af9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"d492f2568ea4a7f1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"6374ca369713f5d4\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"47b98a223cadffc4\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"25749f3c7699bb66\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"e70e74654c5d703b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"5a1e0b5ef061f086\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"3192374a76e10aae\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"c5d1dc1e77d062f2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"ea52e1b071ef52d5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"4e4d562dd7565ada\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"13f47c54f6567f0b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"d0bf002a544a941a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"c4e3b735e519a1dd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"51e8153a35b6b766\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"b9f582ffa5389509\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"0de252d96550012d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"87d7bacc25d5c033\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"c35f69d1233d59dd\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"59875310368ff702\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"9df99aa3382b397b\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"9237e3c2e516f322\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"d0c8d48763366395\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"47a53aa3d4e5b5f9\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"f2a6bad5bb00b5d7\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"b586b5f8ad0615d5\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"aa3a3e090e7cde60\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"c33ad3e7766963e3\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"3593ab1b3a446e1a\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"0de44a1d6264fbdf\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"5479cede4e198ed2\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"139d775c9c22720e\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"66bf19ddd4e4259a\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"8c6787241fe19f3e\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"ba9955b3be48fbb7\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"03e911ba61467fa6\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"2fbfa1558f15410c\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"69cb18be2ab93c3a\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"d95e12d9100bb2c7\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"74368b3794b72e97\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"f7a6ac01007789e4\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"f3e1ce00c1d072bc\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"49dbc7574af7ee59\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"5881f0357cb83347\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"fdd55f09e508fba9\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"bed55e0621487ed3\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"ddfb51bb4a3e4dcb\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"25f8eb8aee244245\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"b94761103657bb70\",\"/knowledge-medium/src/plugins/alias/index.js\":\"a1fdabd745d6a6a2\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"ce3b2a4a7bb9ef8e\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"7bb10ef60d8cfd88\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"b64efddd54b80424\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"c1d2cff9ed38ea0b\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"3b545e0c674c8d15\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"f7f999aa97d2b5a3\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"f88bad1b5fd80589\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"0572804ff26f45d2\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"f5e03d119e8e35d3\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"b8e448c3a83e2eee\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"b25c77d75c9388dc\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"70ab360d307537c1\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"c83fae0a0f03e000\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"8649512b5c98eaa7\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"64e903de0cca6902\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"19b5a616cf5fff75\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"8dee98f7b06d5eb0\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"d46aab77e8a67e90\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"2d1d94c8d5facd91\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"e03d38480eaf1538\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"d90d9d8568d9c29d\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"73dd36bc6640f8c8\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"c9948fe66fd4a01b\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"378d4b8101d95e1e\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"57a37b2655692639\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"33ecc4ee2fdc470f\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"6b04a193450981d3\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"3bb0e936dcc01491\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"ccf542dca512d788\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"e82e6b9ae6932467\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"6b90b65e0c2a6eb6\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"5a52c6127b7fb9d0\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"3e742c18969cdf50\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"9a4b781b9d4ea577\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"088a240cacb3eb1b\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"d8b75e66bd1f144e\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"ea12a86d98afe3b7\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"b0e8020180c00586\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"059d5da5119392dd\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"9d9047afa8edf824\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"54b0604612a8b107\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"59b15fe8eef0fa96\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"833148cd324781f1\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"cc0958a2c1c47108\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"813fd4ba544928dc\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"6e1405e147beb736\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"deb98ddc98da5781\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"6de2e7fc58e9e639\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"c17c091d87c588f4\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"c2ab06af28f6186e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"719735a2c171d8ac\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"b3456932e0c577c9\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"5413fb055a268163\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"ffe9fc13109332cf\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"982292ae81f155cd\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"da7f4c5cb2867c17\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"07e0b004271ed82d\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"91e820b09cea4865\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"9384d3d051644932\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"abd98d15ff2b1643\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"ccef9e0c4b9dc784\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"77cd191bb832fa2e\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"93fbcbb4406c8eac\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"3618eaf1026770c7\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"f0f015ef30afea01\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"9272bb6c60640a58\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"359c305a36a5d2ee\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"3cdb3dcd6bb83c92\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"ef0a379bb0044808\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"994b9363f9d5cae0\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"41598adf74ffa5e2\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"23cb4ef65c2a9bbd\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"854852a7bd87d2bb\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"83351e11aaa4b0d7\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"06132834ff1a62e0\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"ef27336fbc0272ab\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"2f35f2fe780b06ce\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"c8ef63714d98ae5f\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"2155a70dadfdf410\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"c3427f13d2473928\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"d9d0864503864cfa\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"6a4e636f84873d51\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"a8fca65f3544ea04\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"c93bab541fb21422\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"8ad8cc6d710b6e76\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"bd393403e839806c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"016d4472acf87e0b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6ee942c68a025d65\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"a9b2d0177b02d23d\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"5d83173ea651b6d2\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"d1bcf6b971efb077\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"73fa31e9b74e3aca\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"1c67d44b50f7036b\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"f9d9e3fb0858cfbc\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"b081c69ccfea8f91\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"3b3f79e9d5133dfe\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"99bba0ad0756506b\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"8f12bb57776bbc7a\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"09d690ffbd4270e6\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"0dc9a90834ab7652\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"aa783a11788f5ba9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"bf5e04af135bba07\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"25e29d053ddec23d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"7d8c43f7b26b97e2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"e1ac214f1bde1b83\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"236f0012279d6c16\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"64570436007bb9dd\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"263c51ac684678e4\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"9b6c70716d0e94ca\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"2fcf4672b5a903c0\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"46dfd48748c58d9d\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"7dc945c902ac2187\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"0edc1d9538fed9cd\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"997daf60e6364eaf\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"82029b8d93729eab\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"aaf385f48542651e\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"9ffa4fc805c223bb\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"2886c45a83ed02b0\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"97802f5e7cf2a872\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"eb22c076dfd48c6e\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"6994a42f55b08457\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"227aa9ab9b5a70c3\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"ac293ed878946c47\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"b0c3ab0c08e2cd79\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"9458843d3ab73407\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"0bd8e3e2abe99cec\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"7bff55cd5686073e\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"1f1e38808bcacc13\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"cc29f81e0e8ecc1b\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"639bcc6f586b61fc\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"6988cd5eb66d086a\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"56b70288d89abd03\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"9c4a28d639905dcb\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"99772b09d9734bb0\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"0299d0dec3dc2b6a\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"c397c4fce080b820\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"82f1750099194826\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"7e60cb83b6ea1259\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"888bdb6fdd9b8a52\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"7b1396303ed6ffae\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"d18f8c7f6bf43354\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"6e66230d4724e3e4\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"3a3c3d1c2294cc91\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"28972a17bc034b9d\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"d38f1861934436fd\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"893f0c97363f3bf3\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"b6a0c2c0a749a822\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"0f7527b5d43a6bc7\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"718a5ed55f2c57d9\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"299151de9af698c7\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"08dbd1ff3a8e7937\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"93c743a891fc65c1\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"870e5f26608adfb4\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"fe168dad2503ef69\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"16c1270481b09ec1\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"debe933f1d58c780\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"bcfb39dedce84448\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"2fc76949c6e127d3\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"13b4bc95d69a1c2b\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"4c12da2e35a67a1d\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"8180a4670ca72a6c\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"fb84a829826fdc72\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"53686199236d9422\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"88d5125a5e1f020c\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"1eb1b0bcb5c65401\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"bd994df6d0131f4b\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"9a9edb7dd9cc08c6\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"68b9c8628c124ca9\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"cc4694c24531dde4\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"dd4843721c30a2b9\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"31ac597e6ac9e6c6\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"36e2e01c38f7fb29\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"9c658019eefbfe6d\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"6e327984806b5b3c\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"e63be50830260419\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a7e5d20d5929f4a3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"adfd175c4ce65309\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"6bc9e544e84cb7f1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"f5c8dcdbfe497e7d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"c7e8d0169ba1ae2e\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"8ac7a18838c8d8ea\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"fad4add483113242\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"1cefe2af0feb6f83\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"848aab799a51a67f\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"a528bd9909d4a241\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"31d819867ae7b3ee\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"90f2228a41883d3a\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"c3e0df8e01bef794\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"9bd7c3a416672d24\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"afdbce8f98d9cbc7\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"1cc22d673544701a\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"0d3cd60ae65668d9\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"2d0467e8a84bd40f\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"f112787f34fd48fa\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"c6da98cc36092fa7\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"e3b26351701689bb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"7734b614a4420497\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"cb2593338a939f7d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"3c7da714ce38eddd\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"6c214aeae1e6c74a\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"f9e9f58da7133914\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"5ec70b26c999347f\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"90f61c60745ab74e\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"d38a29d6a5a24e46\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"897420240f71f62a\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"4bb14f8dc1905387\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"f98842c9b97e8156\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"d054603bce3220e1\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"85122de2054ce76d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"3a830dd50c30cccf\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"ba421292d0c23c2e\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"5354e4bdca8e66de\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"27ef2abf687a5b46\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"e98422b3631d794b\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"7818b7219403b76a\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"4be8d1eef11bfca2\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"d3064d3db2f2c5a1\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"e2d85bb01e0253b2\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"9764a58e49408187\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"b114a2a479567885\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"0bcbb14c37c78b1d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"c2a935fd8438593d\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"df72e49af5809ce6\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"4973af54686be199\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"72cbce763780e841\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"331e074926d65228\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"2af62c69d1bac671\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"63e47fb039d0d9a8\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"11e759c518ced655\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"4ec78cbb5dd7ff87\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"ea5a019b8227dab5\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"26592771dceb826b\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"1bd6310cf4db967a\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"c1e5afb80591c744\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"1548de1690146c86\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"7e65e15c08b8d5d3\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"de927a2997450628\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"7f885e6e5aea2bc8\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"f292737a8d662e32\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"e9f9280e2730113a\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"9bdc23a545928843\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"02d78d54ab40038a\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"15f3c44d61368307\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"8c8aa5ffd3678b28\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"4ddb2d80a9b87b02\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"39bb8177cc24dc16\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"9729f81f5df06422\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"6559bff4fff32fec\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"5c6a74d0fb880625\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"2a9c630ecb9675a1\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"d333732c402e3cff\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"1e3541f27e37dbb1\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"6e1dc6416c63fa73\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"12d27647f3527dab\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"6131400399eb7e2c\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"74d2600804937804\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"e98dc4b7c6beddc5\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"4248e188fd8a90f2\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"43dced3c43588f11\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"d5f32dcbf5b7cb01\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"9176fc886806eea2\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"d8e37ea447d13c86\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"491f0cc46a20c131\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"637ebfd56b31512c\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"89e44ee013ce5e9e\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"513702115e305c71\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"c0b3b8d1d7d2f2fe\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"e9d02b20026c95be\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"57d5df20407abfe8\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"b479c0293e6b32d5\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"7969a4b791f01178\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"a1d577f53d2ff05b\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"3523513fe903e074\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"3042641363375f12\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"5a6df899e2fbc2f0\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"d5d0c2febaa7a47c\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"a6f96580e712be8a\",\"/knowledge-medium/src/plugins/geo/index.js\":\"d0bcf6f3ff869dbc\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"6515c373072250cd\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"8d1e9d74724f3665\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"cec29c6b8880602a\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"7a88c60a8df34e3d\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"e00f4e0f63f321f6\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"ef3f73fad96a25b6\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"4048ac7603c0b882\",\"/knowledge-medium/src/plugins/geo/query.js\":\"5e3c22d29d028832\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"f24b5e3c4ed9788f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"9c16f121afd9cec0\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"18a9d5e8292469d7\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"e8b13737e9c1ef9d\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"b1543785f28e9eb6\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"65274aa7ca6fd28e\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"0258c17acb0b01a8\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"613902b51dada659\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"22dda87c815b0b3d\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"08c78c7affe5ed6f\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"8037c5877c52f39e\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"848e2b8f3fb702bf\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"11ba7404013345a5\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"ede40abf9849b1e1\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"e49acc7142ebe625\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"1c372a16d05fc617\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"99b7e7fd650677c9\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"f5a43f36d285414e\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"73f751f00f7bdaed\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"327b7c622c061acd\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"7ecc4e28b8794a27\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"505377145c8df624\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"53414f26b225a7ed\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"73108e29b80b1640\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"f642cbe6273d2264\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"2765d1ab4fd48891\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"3e51952dcaf00c22\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"9305d5f1962fdf95\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"23454affe266588c\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"7c2c52cb2b32de44\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"73d247b9c8dd613d\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"daa9008365853bb2\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"22ae9133748d2c47\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"a51323974decd433\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"7a50898057331392\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"e090cdae792af90d\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"5602a30d2bedede2\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"6a7df31f812e4669\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"b4e7399a08ad1357\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"5766c255ae7f77a2\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"7c480bbdf5ed70aa\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"970cde717b58015c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"255716550e0690e8\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"4c00d8915b6e466d\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"c116cc526116caef\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"7bb572d218243c73\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"ba0a1537afd2c182\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"4dd88ff4e4db5c71\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"2ad5b88633fea679\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"89a658c2c81c281c\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"4fa785d7a0477ae8\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"71e87f25054a591c\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"e666142fa90fb4ec\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"7138b6b549c254e1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"2dacb508dfcfdde7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"d7e68f00fef3e1b0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"2c9fc9f4b90a5162\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"78cbea8b3af9a4f2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"cbb6a837874b43a4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"41a9650595f1ca1d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"47402168bafa4f1d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"2d792401e7a54371\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"87654b5be650d2bf\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"b543ac54e68b7971\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"63557a652eb70bdf\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"09fc6b239ce73041\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"f2bec1e64310dd4c\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"2ee2b6f995b0ced7\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8bc9087fad3774ec\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"d65287414f0d8821\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"af23b289721791b4\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"493ef7d8c505bd85\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"886faa5c61f4042b\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"f4501dbdd50f9a02\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"7ee44c3b63522cc9\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"85dae173cd76fe35\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"af83f0ec0d2f9740\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"c9c3a99d0eff377e\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"b49333269a467fb6\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"5fdab5d6abacd6f4\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"2046615fb4ee3c99\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"2bcf31710b3450ba\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"49ed675373cf9cfb\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"2e98c9c38f4e859f\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"37f2e61f75d79992\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"9f218d4ffce2c2f2\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"d728bd45a9a008d3\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"d14252f9f673b8f8\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"c4db8918b9d2f595\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"076e7130ecc90c2d\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"467b05e87586798e\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"5c521ca7e934ebe4\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"39a122bbd88a38cd\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"979754b475f6fcfb\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"929f72bfe95fef43\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"ee64a724871b0734\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"7f5203c5a7d95b91\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"be2f1b06897382fd\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"c58c93614bede963\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"edf5a79844f98f71\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"cc5f3852a5ab2dd7\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"3b54cdcb83c10a76\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"44eee55f2521e135\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"b9586c4af8e4fc74\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"a84e3b1f7bd4f461\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"24aa039063480433\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"a4df3b17ebfb05cc\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"015285935f6453ec\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"a0cf3125bd1b7e99\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"8e8d79059dbde988\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"16dacac0223a7a34\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"85ea39e67346c9a8\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"9ec84af694b37418\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"e6a19de73ea409f9\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"bcdf5a5a3ec33057\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"ee4726f0d09f5e39\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"2532263725a5b986\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"9dd2f83271f66a7f\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"40011a29825c91e9\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"d91d1e0e2d2d2e4e\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"4f649a30a898cff6\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"5b2ec90d7ed43334\",\"/knowledge-medium/src/plugins/recents/index.js\":\"230779a1dc3d74cb\",\"/knowledge-medium/src/plugins/recents/target.js\":\"ce0fdfbf7dd0a897\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"905a1fe26f3bb836\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"78b80b9eb2dbac41\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"73935173a0331f0c\",\"/knowledge-medium/src/plugins/references/index.js\":\"69196ee42da11ba0\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"abc598252f01bf84\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"77265c6fe5d1be00\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"8a065a16ac9f0d72\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"af36314c33d6b6e0\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ff395df8c18a78ba\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"736a56545a759305\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"fc7c84f82f4f9539\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"b729a77508edaea3\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f8766f36837d0b22\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"c6489c134052c49a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"33f12871c8c094e8\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"6fd3039410e22c37\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"f2c38cc131f23a67\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"096a0ebfe96ba1b9\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"e6eeba749a44d91c\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"7917b25cdd40e356\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"828648197ec0b427\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"bda166aae0eb2f95\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"b146f13402e8fe73\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"3040188eace25854\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"ae02d15d25382513\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"e68978c995601f43\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"f358ce493ad50e77\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"839fbae38b2e143d\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"e5ee601e8179fde7\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"bd9e200b30a743e8\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"a1067b56a0f8d4ce\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"a0b27e315ed4db89\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"b749cc8b58f8f2ef\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"1b88d11dbaf865a8\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"25477b61a0a48a49\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"53fc8b9d622035cd\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"4ed02546b760d20c\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"70ac00d4a5875cad\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"a0bba511990b0382\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"2235e4dd96535f5f\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"41d0727c513eff37\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"a572288c6420c124\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"69b86945195168ff\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"39c93c92dd5d4e9e\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"2392d9c37aafc897\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"53d0990ca8805c18\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"eda57cc216f7cac0\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"11a00523b020e395\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"e2ec4814c2d54709\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"932ac98324feefc4\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"be04c55d163ed5af\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"16f51f6f6f1159f0\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"d65dccf4043fc463\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"d5a685b4016442fa\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"dce9d0afa7e4befc\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"940d7a7f6980320e\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"40aa32eb2f46adff\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"78a5a55dfbf9ad20\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"0175d02b84740a4c\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"c80f548383ec4f6f\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"f178fe763fa42af8\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"6505f38649e37c3f\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"571e3cb0c7a11507\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"a45124920a0f9345\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"755f2a1167f19ddc\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"d9322d52a728be2c\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"9308760514761c55\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"ecea3ce460d9ba93\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"cadd237e0b945a28\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"e551714c4429d48e\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"23a74354b1a8b2f8\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"804cec84357a65aa\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"2d4dd22a18d301ab\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"799e1979b409617b\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"d272f89456928922\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"bfba963a163bd45a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"cb7e6ac4006d1fda\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4409a7cae6909691\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"623d31060fa4b88c\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"097d3c44e6bc1705\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"05dd6628647785d0\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"9567568c96ede1ad\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"0fa7ae422a75ca2a\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"4f62e8cfed2ea8b1\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"dacbbc6b3b237c79\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"b7c4cbd2ea5f8b77\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"6fc038325c899c85\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"0182cdf0f5e9a5a3\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"509001ddfd85995c\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"415368f5a547800a\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"93126a96a5157382\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"5c760e2961417244\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"73877f64bab4589d\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"7b9c5de56f57efe4\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"52e77a520fa60413\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"32119e6893e30f19\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"1da769b2693f9712\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"d7302102e5b9f369\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"2640905fa2b5c8a2\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"1bd71bf49f3a942b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"2e57221a308f9c9a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"3cf355a60a2f21cb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"8647d8b338d088df\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"cd5584d3bc6ba35f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"492b306cb007ee46\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"5b49fd9571fadba7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"20926fbc79c99d63\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"2ca2a1ddfef05ff3\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"30536b46d666fb3f\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"036ded4ee433a0ed\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"966d5154afd515ed\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"d522fbe6847f9197\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ad12d17366d6d64c\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"42f46ad7ba5aeeb9\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"85c2be48ee8022e7\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"beec43d685902a1d\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"7ca7ad698bdf91fa\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"c21abda7da907dae\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"f442d46ac9396bf8\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"85cd6b55012011b9\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"e428feaeaf524764\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"e86ae247a052ef61\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"9087b0ecde609074\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"99b95ddb568d7171\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"f0e999602fb7090c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"c3434e6d5d6abb14\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"4d1f90211b9b33b1\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"2ff4b7b0b75c2ef0\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e2294448739e2f70\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"9430529ff61d343e\",\"/knowledge-medium/src/plugins/tables/model.js\":\"ddf30d3991230995\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d276521bcaba986c\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"6dce64c3a96c7937\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"3b0794b52d5fb29d\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"d856c31684d9016e\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"41580d5519df88a4\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"5d2b63593e989ecb\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"ca6a57e18c699705\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"57c3a9f5441615f0\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"51f58d9fa78dbde5\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"0c3e69025beb26ab\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"9d9ca4f975740ca0\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"db33dd465a4eca70\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"42381ae03498a6de\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"b3f9fc878ec2d399\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"19f1e24dc1d8b5a5\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"56ff35547818b7d3\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"8a3cf868ecd093eb\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"6580527c6623058c\",\"/knowledge-medium/src/plugins/todo/index.js\":\"9925ec286c98b4db\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"47398d680d4e028a\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"b7006e19001fdc6e\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"75395fa7274858df\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a41f9770fac9a9de\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"dca43b15b55d6cd3\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"5655415da8346896\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"7f9e68cdc58ca33b\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"d30ee69a603f02bf\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"4dda32047ad5e838\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"1b12d4259e7bd9c1\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"ffcd454a2c8cabd6\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"238adec97ac889e6\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"711fde546c918e79\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"30e2a15528844c6c\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"9041e18b28092bc6\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"8b4aa6376d508d40\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"9611914b9fea022a\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"347fc7eb397a47fa\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"5525d0c138a31d30\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"32773a90d29ea978\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"aa6ac81add4f0470\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"1df543f59c7cdde2\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"086a6ed1652c1be9\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"9a31b5e3b5c3ae7f\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"07f57463b558c2f3\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"b8f2ac7b6ae0b713\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"98485298f9a2f7c1\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"30c6f71881a2684b\",\"/knowledge-medium/src/registerServiceWorker.js\":\"c8c5c4e1b8689a7e\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"64019e69e5690bf8\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"1f8983e4ddb69479\",\"/knowledge-medium/src/services/authStorage.js\":\"17a24e4fdfe42128\",\"/knowledge-medium/src/services/powersync.js\":\"d1b0a21e0a3f493c\",\"/knowledge-medium/src/services/supabase.js\":\"4aaf49205e8a6e33\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"2f92d495cfa6fde9\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"454b2126f531e13c\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"def54df6d23de387\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"578ac4e649b7460a\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"e350dd83c78f909a\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"82db757b5d594565\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"5c320108d83f6208\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"773e267c799e292b\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"66e3d2d4f8688e6d\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"81da48d5d1c2c78e\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"e7bfb2ef0769c904\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"1f26d6ed376408ed\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"98196de11cdca4a4\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"0c5d3122334ec479\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"591ecd766e50c826\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"56fe6ecd85704060\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"0159acfaebad511c\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"6136a67ef7ae4676\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"11e6b44f18bc040b\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"d0a668a85c7fa59c\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"002588f96e470f82\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"9f701d36120d5f4c\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"4628de5412364faf\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"b6c126e3d2daafae\",\"/knowledge-medium/src/shortcuts/types.js\":\"c4381f50a1c56b4c\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"d3a35be4a2f964ee\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"7cf3ff67b8b1d4ef\",\"/knowledge-medium/src/shortcuts/utils.js\":\"6abe405b924f6b0f\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"786fe348877e8c9e\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"fd416d9d5ba09494\",\"/knowledge-medium/src/sync/byteTransform.js\":\"8627c938c2ea30a9\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"9665890b17af9a04\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"1d7d391430b78936\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"9e30884005ea2fa8\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"5fd560e4aa6ae66f\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"cbb70b16c2cc7559\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"f94c8652977be65a\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"7cd221285800e87a\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"516d1d68c2937c7a\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"f2ab2004abdc41ba\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"be7df22d3ed07d5c\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"72c40242773ce3fa\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"188619c0329ebbc4\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"6de11e79671f4cb2\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"e50de8785a315208\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"d30635f3c4fea7e7\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"cb5c6337db953572\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"df1437c96df4bc2f\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"ceb814e30504c12d\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"71b97b87ed6452ec\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"91840f2862ebf169\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"6bd40f0e1b9221cc\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"bf81b0b8ebbeeb86\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"48fb9609c0f98dc5\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"1dd2897ca23c659f\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"1fdc9ed5de8eb4f8\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"6f21a5e17f0de772\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"10fc3118467bc9fb\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"51379899d1ab2285\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"cebfdc0db2a2623d\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"2a0efc1c681f0506\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"b046fad656393d6b\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"ab2939b14260f52f\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"cf3b18bd42626657\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"bd1990d3f907107a\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"f8cc073dc4333a41\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"610b7b3b097feaa4\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"b4ed399108970b5f\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"6de02eddc8395b60\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"1a3e392e9db7f5f7\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"328571f5c421baec\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"bbdc3d4f08c6c2cb\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"d242dca8b66d5318\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"b3281ccb95870101\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"e5810f5b0eabe45d\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"63d02f71378719ae\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"c25d9b54e2c649a2\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"3e7f69e8055ef315\",\"/knowledge-medium/src/sync/transform.js\":\"53735d24f429169c\",\"/knowledge-medium/src/themeBootDefaults.js\":\"e9b1e83e50f2ba1a\",\"/knowledge-medium/src/types.js\":\"c0aaa0928a514610\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"844ce4791812d607\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"9522f3ba365001b9\",\"/knowledge-medium/src/utils/array.js\":\"5f1beb51951f579d\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"6592c1fd64f11dc2\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"87bc0a38095ee115\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"70718bff23fd1757\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"3580745bcfafe4b7\",\"/knowledge-medium/src/utils/callbackSet.js\":\"4bd843e1c9cbb798\",\"/knowledge-medium/src/utils/clientId.js\":\"29396ebbfeaadc92\",\"/knowledge-medium/src/utils/codemirror.js\":\"408182809b0d6ed0\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"8334a815f236b00d\",\"/knowledge-medium/src/utils/copy.js\":\"f5acd26959f45707\",\"/knowledge-medium/src/utils/dailyPage.js\":\"5724ed0b7fb363e6\",\"/knowledge-medium/src/utils/dbForensics.js\":\"7256948030d9f6cc\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"c461dc74376be5b4\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"80101fd595e41ce4\",\"/knowledge-medium/src/utils/dialogs.js\":\"9be55bd0164cb29c\",\"/knowledge-medium/src/utils/dom.js\":\"6f951b561d6770f3\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"8ca74f655e6dec31\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"bc41c56935e4e4ee\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"a8f0983a3a0652c1\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"1c03d9b1ac283dbf\",\"/knowledge-medium/src/utils/flipSlide.js\":\"632dde3ee8b73e89\",\"/knowledge-medium/src/utils/fnv1a.js\":\"0e9110b31d10c955\",\"/knowledge-medium/src/utils/formatBytes.js\":\"fba79fd10775f630\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"09fb9ca5b1c5a933\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"b3429826ccca55a3\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"705b9a01c7ee8624\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"f8664f144177b236\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"61121bc8f496508d\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e973fdf4763bb40b\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"3dcfa5195a358ea8\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"6b419f08d05e13c5\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"c5e62e5e8827f1db\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"225925f7eb7e43bf\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"e802c419ee9ccb9a\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"926a3c8a77d221e2\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"5948271acc44b312\",\"/knowledge-medium/src/utils/markdownParser.js\":\"3249bcbe2a84c280\",\"/knowledge-medium/src/utils/memoize.js\":\"b901013e16746a2c\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"91b6132779e6f14b\",\"/knowledge-medium/src/utils/nameList.js\":\"dc6cd3fcd36dfaae\",\"/knowledge-medium/src/utils/navigation.js\":\"ba03430aaeb88505\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"07633778640ce9da\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"0bc3742de3698d1f\",\"/knowledge-medium/src/utils/panelClearance.js\":\"8bdfee337a87f393\",\"/knowledge-medium/src/utils/panelHistory.js\":\"652d0a539c724228\",\"/knowledge-medium/src/utils/panelLanes.js\":\"87b65713becdaaa1\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"14fbaaf1be9cb4c3\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"7928bfc2eee8ed7c\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"2bdaf2dafd079aff\",\"/knowledge-medium/src/utils/platform.js\":\"9dfcf7b39b7a6372\",\"/knowledge-medium/src/utils/pluralize.js\":\"bdbebce4faabe665\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"5b95f39790ab8ee8\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"1af691aa2767b2c3\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"bf736645516b19aa\",\"/knowledge-medium/src/utils/react.js\":\"7a357fb470085c02\",\"/knowledge-medium/src/utils/relativeDate.js\":\"d9ae7e05f424b7ea\",\"/knowledge-medium/src/utils/relativeTime.js\":\"b3d9a5fe2b70538c\",\"/knowledge-medium/src/utils/renderScope.js\":\"529ed52c286d1d65\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"f408d1bbf5668b54\",\"/knowledge-medium/src/utils/routing.js\":\"7d93281ccc8e3ada\",\"/knowledge-medium/src/utils/safeMode.js\":\"ca949c0aacdf92cf\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"62af901a7e17eed1\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"c2a10b21bda3be65\",\"/knowledge-medium/src/utils/selection.js\":\"964cf9a1734a340b\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"671b450f72fe5e98\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"b572e059576f51a2\",\"/knowledge-medium/src/utils/state.js\":\"05175be243ef52cb\",\"/knowledge-medium/src/utils/string.js\":\"441c7183ace33a71\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"716e1f56d7ba3547\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"70a6a8f747c40682\",\"/knowledge-medium/src/utils/toast.js\":\"3f8d0ad507141fed\",\"/knowledge-medium/src/utils/toggleStore.js\":\"9dd1b823da82a2ed\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"8a5f2c059446950c\",\"/knowledge-medium/src/utils/userActivity.js\":\"b1e53d6b9c530855\",\"/knowledge-medium/src/utils/viewTransition.js\":\"37179634d0aa5adc\",\"/knowledge-medium/src/utils/viewport.js\":\"400996a8a14fc499\",\"/knowledge-medium/src/utils/webLock.js\":\"bd4deace49c50044\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"cd033e1a75710441\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"e32017c666e9c9bc\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"64c46c3136d14048\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"8db5e1eef2f5d2ad\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"6a1ec7d0fb92c73c\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"5c89554a70d5d7b1\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"0b9b22fccbc2ca30\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"2911bc48dd99cc9a\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"45dd4653b838eef0\",\"/knowledge-medium/src/vendor/react-dom.js\":\"49d6c33bbe74c301\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"151c7f633414979c\",\"/knowledge-medium/src/vendor/react.js\":\"748bbcfa6ad0fb5f\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

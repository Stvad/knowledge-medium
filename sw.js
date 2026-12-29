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
		buildId: "3d55ac0b032a-d74e24ff",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"4b4b07676c5f21a7\",\"/knowledge-medium/index.html\":\"4b4b07676c5f21a7\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-C8N9izla.js\":\"d99026c45e2ce640\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"732e8ef0c2433ee0\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Bd2WO2rW.js\":\"e600dc0670179205\",\"/knowledge-medium/chunks/FacadeVFS-BtA8QTDX.js\":\"c92970910a25e5a8\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-D9xq6u3Q.js\":\"9ec1c30a707d0046\",\"/knowledge-medium/chunks/MemoryVFS-DI39QKgB.js\":\"18d93a4a5e0a73f0\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DS7_03_u.js\":\"acd128a0ba3d8070\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DX1B3dvz.js\":\"97b8391f46d6aef6\",\"/knowledge-medium/chunks/Preview-Bylhrttn.js\":\"4e1bd7dcf185cfa4\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BtyR1skS.js\":\"1be7ad913a8bbb44\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DnWku-mw.js\":\"aaf593fb1e3d99a6\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BFVVXSHY.js\":\"3bc6381ca5dbb00f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-Di5Eyy9_.js\":\"ad8c592e41185d47\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BOd5glqm.js\":\"1a48e26c0f886530\",\"/knowledge-medium/chunks/react-BaO2JW38.js\":\"fa09f4800eb2fa7e\",\"/knowledge-medium/chunks/react-Coh1sW_v.js\":\"7bc70fb2706caaac\",\"/knowledge-medium/chunks/react-DJCZbygw.js\":\"17e4ae333178d7c3\",\"/knowledge-medium/chunks/react-DU6NBPP6.js\":\"e14c2ad3ea78d037\",\"/knowledge-medium/chunks/react-DiSg_I88.js\":\"12a54f558c767e02\",\"/knowledge-medium/chunks/react-d1gyEzDM.js\":\"99fe8dcd3709e53a\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BaeRjYbn.js\":\"fef4666e30909afe\",\"/knowledge-medium/chunks/react-dom-server.browser.production-B0NdmUoy.js\":\"f3e43ddf644c74ed\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BZaHmHNU.js\":\"7595d5c7cdd0cca2\",\"/knowledge-medium/chunks/react-iOVrru9x.js\":\"4d43f513ac4638e1\",\"/knowledge-medium/chunks/server.browser-D4LbsPEr.js\":\"fe72c59b2283a63f\",\"/knowledge-medium/chunks/textarea-ngW1880c.js\":\"f0648e786c73676e\",\"/knowledge-medium/chunks/ui-B7KztvG7.js\":\"bb1b6410a3ae23c2\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"9ff67a75a2229c5d\",\"/knowledge-medium/src/appUpdate.js\":\"3d36405f8150b813\",\"/knowledge-medium/src/appVersion.js\":\"8f7655fc77af1a65\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"8feb765ac4f79177\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"a3599c438d732c89\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"57f379d3abbdbb19\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"fe099e0874f19429\",\"/knowledge-medium/src/components/BlockComponent.js\":\"ab741ef44b1a9d3a\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"5d9e94500900fd12\",\"/knowledge-medium/src/components/BlockEditor.js\":\"dce4631b3ca8de95\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"fcc13222692d2e87\",\"/knowledge-medium/src/components/BlockProperties.js\":\"078b3703c3f91966\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"5ae37fc9e8aa679c\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"510e03f3072faf83\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"01f5e8ad4831f2b4\",\"/knowledge-medium/src/components/DividerHandle.js\":\"920380d16d8cedf4\",\"/knowledge-medium/src/components/DraftEditor.js\":\"ebb011d1dcbadfd0\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"db37b3d38a2a8fc2\",\"/knowledge-medium/src/components/GutterPill.js\":\"d052002cf8028152\",\"/knowledge-medium/src/components/Header.js\":\"d081864fb3f09169\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"5cb27a236e01db01\",\"/knowledge-medium/src/components/Login.js\":\"756866f025a39cfb\",\"/knowledge-medium/src/components/SourceReview.js\":\"e13fc04b2972dd49\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"631f38f357221a89\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"90e4cde34c16c039\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"60996e32738dae1c\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"8eb23bada472b8df\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d9605c389ab2e41e\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"3f13660f6b4dc482\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"8a615d94c1fa11fc\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"86459283ad39be95\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"ec446ec29d453852\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"7fa17556198f50bf\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"294bcdefbd102afc\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"d65bc993c285efff\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"e9405392a4925734\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"93d4159cc938d057\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"42d03f748665edc9\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"b2cc4f1413967256\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"c308ef2dde1a51f2\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"167b1dced73c1c08\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"7430a9342d76dbf7\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"774d508867f1f7e5\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"72b457e1cee2bf19\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"6fd3ef365fc2e4a6\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"33d5c58a697bf42a\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"08909ed0af88d303\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"59d814af41d5fdca\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"ccd9a68a73b2a6a5\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"a9e9255443a204cb\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"f6054d4e146820cb\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"ae9ecc01fee62a0d\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"ff02fe2a68168d7a\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"1ce7b0877a912d13\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"d550b39e88238dd7\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"03f629c26ca83562\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"7bdd7d468c475d32\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"4edb7f9ce76b4b4d\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"8dee77c53a612c8b\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"5e444d498ce7530f\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"6eb2bda882dd7371\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"e95248a0b58fe74b\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"0ecbddd22808feb4\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"1753124f598e60e8\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"b227aeca38d5008e\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"06dd2e0f13ac154f\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"b2c961fd3a894b7b\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"2584e7cc4d690913\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"391a7edc285da091\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"f47edadfb5a99cdd\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"5d28cb715219f2a1\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"72594d4f8c74515a\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"04294009f4aa3f76\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"bdd4a84749f9f8a0\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"fcabfd5d3fbdc1ff\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"f28baea461552ed0\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"c8bfe644a9cff2b2\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"2b22d59a51b51153\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"46e27efd6cf10d3a\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"5432a2ed495ceecc\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"b7c6596d265dc14d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"2afe4b2180d30156\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"8641f9c578316c3b\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"238749e58d126820\",\"/knowledge-medium/src/components/ui/button.js\":\"83a29655f6c34cb1\",\"/knowledge-medium/src/components/ui/card.js\":\"411db6976a28f934\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"9b9d46e5860ca2f9\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"a2b13dfa3631e150\",\"/knowledge-medium/src/components/ui/command.js\":\"a8a9001d3d4ecda4\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"5d9428640acafee0\",\"/knowledge-medium/src/components/ui/dialog.js\":\"deacdb43145782eb\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"579d0b6781dc2ffe\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"97ad63a7a973323f\",\"/knowledge-medium/src/components/ui/index.js\":\"69045f6e3cc2aab6\",\"/knowledge-medium/src/components/ui/input.js\":\"30f8534fd708054a\",\"/knowledge-medium/src/components/ui/kbd.js\":\"9e3378435d35a9af\",\"/knowledge-medium/src/components/ui/label.js\":\"f8eb7495961825a1\",\"/knowledge-medium/src/components/ui/textarea.js\":\"ed5129f08428de65\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"2ba528ba87854cac\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"1b3d5cac5aea5551\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"498aa2d8181d325a\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"56f434653abce4a4\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"141a6e4d83b3ab59\",\"/knowledge-medium/src/components/util/error.js\":\"f1de1501c7b1cdf3\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"4fd8742eb2153317\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"5fbe523b889ce727\",\"/knowledge-medium/src/components/util/suspense.js\":\"3d622693be984475\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"4bbad0a9badbdc23\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"5364aeb16466d3e0\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"ba2479051d31108e\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"5cfdcac8865f846c\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"11c8d7e6e7aa6522\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"5705a619fdba1c79\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"309d55c831901b6a\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"4e87536cf712c251\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"66b3b674c0efd169\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"7011b5064fbf1cd7\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"4f5d75878e3fc85c\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"071a1dd4ef437356\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"21bc85e1db29a37e\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"268b347b32ac174c\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"71549d049344e559\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"5c89cd5595670ac2\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"5bfc86d59954576b\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"904a16d5945997a2\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"53b6fe2610b78cc6\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"047d805efd71993f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"813476f11005af46\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"5c703f28738c25c5\",\"/knowledge-medium/src/context/block.js\":\"da5ad0ca6250aea7\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"82bf82641d2248cd\",\"/knowledge-medium/src/context/panelControls.js\":\"95e0effbe3911e71\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"7356fb40b6329b5a\",\"/knowledge-medium/src/context/repo.js\":\"a9fcbad949bad0d3\",\"/knowledge-medium/src/data/aliasClaim.js\":\"829053aeee1f6b4d\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"2d9de5268a42c22a\",\"/knowledge-medium/src/data/api/blockData.js\":\"2cb1adc9817ef84e\",\"/knowledge-medium/src/data/api/blockType.js\":\"e29e18968a07641a\",\"/knowledge-medium/src/data/api/changeScope.js\":\"27a4fc56fc1b1803\",\"/knowledge-medium/src/data/api/codecs.js\":\"3733ee9319900ab5\",\"/knowledge-medium/src/data/api/derivedData.js\":\"625850da2c28ffad\",\"/knowledge-medium/src/data/api/errors.js\":\"5f0d453b83399ecc\",\"/knowledge-medium/src/data/api/events.js\":\"bc8d8266683a8559\",\"/knowledge-medium/src/data/api/handle.js\":\"7911635f9d1a3889\",\"/knowledge-medium/src/data/api/index.js\":\"4fdc7842f32ce6be\",\"/knowledge-medium/src/data/api/mutator.js\":\"4d426004ef46d956\",\"/knowledge-medium/src/data/api/processor.js\":\"138dbeb37734e70d\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"bce31d1830286a20\",\"/knowledge-medium/src/data/api/query.js\":\"10e125e221e2ca4a\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"980cd52d00bf36df\",\"/knowledge-medium/src/data/api/schema.js\":\"7911635f9d1a3889\",\"/knowledge-medium/src/data/api/tx.js\":\"7911635f9d1a3889\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"df472aa32c323141\",\"/knowledge-medium/src/data/api/user.js\":\"df0346f3148609f6\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"90be203e41734804\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"8e3922b8e3cb636b\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"0d0fd22e996bb6c5\",\"/knowledge-medium/src/data/block.js\":\"df2883089e4f5434\",\"/knowledge-medium/src/data/blockCache.js\":\"35c1cb34d1b92b34\",\"/knowledge-medium/src/data/blockId.js\":\"39599d5736133155\",\"/knowledge-medium/src/data/blockLiveness.js\":\"c41eeaff6d9aba17\",\"/knowledge-medium/src/data/blockMerge.js\":\"eb3831833c7b7e53\",\"/knowledge-medium/src/data/blockSchema.js\":\"46ec635c45bb3fd3\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"a3ac415e22b2e779\",\"/knowledge-medium/src/data/blockTypes.js\":\"a396e69273eb91af\",\"/knowledge-medium/src/data/childrenView.js\":\"464e6021f9b272e4\",\"/knowledge-medium/src/data/clientContext.js\":\"776353e3efbf59dd\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"975038b28ed49634\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"fa24168311725ad8\",\"/knowledge-medium/src/data/derivedIds.js\":\"d165ae0459921408\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"e42c8fbaa04b91c0\",\"/knowledge-medium/src/data/facetBridge.js\":\"13042a48b90eb0a2\",\"/knowledge-medium/src/data/facets.js\":\"2a31a1fc7a3c9e6e\",\"/knowledge-medium/src/data/globalState.js\":\"9d352d97c3423299\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"a6cdcb845312ab2e\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"5aa051b0a7cef6fe\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"e9658f5fad782eaa\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"76405e420c0c9f05\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"5297b7f682702b79\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"1bb9ec5e745ba1ab\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"4f5d6ed3be92099d\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"eda3965846a88966\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"42f488603ed8a045\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"0104f3c57de16258\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"c526f9c7161b916a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"c5190ab6011bd7fc\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"aa226116fc731bce\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"e9ebe5b6aa4d6d38\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"b035b4c350a4a184\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"c62a260652f42eaa\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"4c992709a761cbd4\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"8842d78c93bf687e\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"3d96697dc952a629\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"8a69e8fd53bd2879\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"e42c06534cff94fd\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"e3c581740deeee16\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"99a70a502727376f\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"b8200bb2c61ad57b\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"38fd96a81937452d\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"469a67b71f88d70f\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"384902ce6feee8c0\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"c9f071cf4c31252e\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"b1b653fd729a1438\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"d1bbe58169eaae4f\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"8f59d09b88a71de9\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"64126f09274d38bf\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"31cb163ef83fff4b\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"eafe668fa308e7e3\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"a63ea4eb8f19c656\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"fdc8ce5e7e45f4b0\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"8a8e0937de5c9502\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"35be3fa4fbc7b0d9\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"baa363bf180ecee0\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"b2dba966ad737eeb\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"b59fa1999e72912c\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"c636b8b53d2c7b77\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"aba96e8e41cb1aa7\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"509d7ff7d793a95c\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"f68b189f714b0217\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"edbf510a13e641f6\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"1b8db4d9963b6b83\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"b3281d85d3fe0a7a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"c2d3fb44874785d8\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"5234d7db0a154800\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"3f195bb5e45744eb\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"cf1475c00a9fcd0b\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"a4b5ff6be850951d\",\"/knowledge-medium/src/data/invalidation.js\":\"ae2a3a9e1278a990\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"9902a5a9222cd481\",\"/knowledge-medium/src/data/kernelPage.js\":\"70e0fa552d44a764\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"5e1e781640470e65\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"0451ad7ded960175\",\"/knowledge-medium/src/data/localDbStorage.js\":\"5682ca38fce2b285\",\"/knowledge-medium/src/data/localDbVfs.js\":\"75e7c86e858ff830\",\"/knowledge-medium/src/data/localSchema.js\":\"c0bdcf72d3e11628\",\"/knowledge-medium/src/data/maintenance.js\":\"c091bd25e8c03682\",\"/knowledge-medium/src/data/mergeProperties.js\":\"ca8f1becab6e1b62\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"591b8c874e47239b\",\"/knowledge-medium/src/data/migrationsPage.js\":\"5f28708633f49b56\",\"/knowledge-medium/src/data/mutators.js\":\"ea5815f62e0aca71\",\"/knowledge-medium/src/data/openEditorState.js\":\"b3611eb783dbec72\",\"/knowledge-medium/src/data/orderKey.js\":\"9a3c76e4791d95d7\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"e0f734c335168f78\",\"/knowledge-medium/src/data/outlineSurface.js\":\"d012da0b442ea595\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"f3a7b42f55af1a16\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"2516ceeff07725cd\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"1da462fd0a013e1b\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"2f9270b49b5b3d90\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"dd88d04ae02a998e\",\"/knowledge-medium/src/data/properties.js\":\"2546f606f67e1606\",\"/knowledge-medium/src/data/propertiesPage.js\":\"d61791f2465e7f14\",\"/knowledge-medium/src/data/propertyChildren.js\":\"d4f6f9c8d8db6176\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"12c4053e207311ec\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"f9a26dd9bd7b129a\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"3810d1eeff5f853f\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"db448c7977843f8d\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"db6be03a7af30fcf\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"920af9d6661ecc87\",\"/knowledge-medium/src/data/propertySeeds.js\":\"787f7cab85b0db84\",\"/knowledge-medium/src/data/recentsPage.js\":\"0df8ae79e23bd3ce\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c96a7c68bb18374b\",\"/knowledge-medium/src/data/referenceBlock.js\":\"8e0124649d6691d9\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"05e98136f2b94b1c\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"6dbc62afb84775fe\",\"/knowledge-medium/src/data/repo.js\":\"bc57e98404dcff5e\",\"/knowledge-medium/src/data/repoProvider.js\":\"1e86afe46ce2456d\",\"/knowledge-medium/src/data/rowProperty.js\":\"6e3de96f6853ff12\",\"/knowledge-medium/src/data/searchFilter.js\":\"d2c1e9312ea11ee7\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"c3a61dd581503fbe\",\"/knowledge-medium/src/data/stateBlocks.js\":\"c8db8dd936cf472a\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"6806a8bd7141c6f4\",\"/knowledge-medium/src/data/structuralInsert.js\":\"da9db71e39a212e1\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"98c6f36275854903\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"73d9ec00d2b1eba9\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"9312152c3c0fe4dd\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"5937464e0b5912c2\",\"/knowledge-medium/src/data/targets.js\":\"440213abeb4e30cd\",\"/knowledge-medium/src/data/typeColors.js\":\"f8d4f10e41e7b37c\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"3ecd15f2582a50e8\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"0c777c48f1a6e2b5\",\"/knowledge-medium/src/data/typeExtraction.js\":\"b966a9acf8d5880c\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"c080183f725457cc\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"dbf69f01f040defe\",\"/knowledge-medium/src/data/typeSeeds.js\":\"a44dd7dc70386e51\",\"/knowledge-medium/src/data/typeTagger.js\":\"8d6774d25712164d\",\"/knowledge-medium/src/data/typedRecords.js\":\"d2fa1c465662ee4c\",\"/knowledge-medium/src/data/typesPage.js\":\"6f6b6793e39f832e\",\"/knowledge-medium/src/data/userPrefs.js\":\"3f05a05904725eb6\",\"/knowledge-medium/src/data/userSchemasService.js\":\"e0ec3be6cc48faa4\",\"/knowledge-medium/src/data/userTypesService.js\":\"480c0143fad356a1\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"438a993127c90cb1\",\"/knowledge-medium/src/data/visibleChildren.js\":\"66b12ea4cab7fd64\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"ceb97b2c4e32ee91\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"3146ae110d9842b2\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"562816d221ff8dcd\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"8d7a2d07a1108c44\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"31d45272a00d8889\",\"/knowledge-medium/src/data/workspaces.js\":\"9fdcb9651d23d03a\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"aa8dbf92d32823da\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"ed8199443450cf26\",\"/knowledge-medium/src/editor/atTrigger.js\":\"be00d8e1482d77ea\",\"/knowledge-medium/src/editor/autocomplete.js\":\"3100d29e152d1f5f\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"f0f508ba05238c44\",\"/knowledge-medium/src/editor/contentFlush.js\":\"7058ca3a582796f3\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"75743ef948991964\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"a4150c4abc44d70d\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"99f96cd75d2ab5e7\",\"/knowledge-medium/src/editor/insertImage.js\":\"e44857327be653e2\",\"/knowledge-medium/src/editor/openReference.js\":\"8462ba9d5cfefc70\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"34bc51f2d2577b9a\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"e134af2e82d4f4f2\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"3cb302453d25e0c3\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"e82c1daf9f8ff0df\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"6624afeee91529b1\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"464c5d306ae9e468\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"90cbc7d9e947a7ae\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"cd7327d06b72e4c0\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"95a7acd7c550fc39\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"c5f018b93f533842\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"c77536b588d4fe52\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"2744958fdc82bb72\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"5ff789c8dbfc8f79\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"8af575cb443d2a24\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"9cf2e6b776ff18dd\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"947f9c0fedc77825\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"12eb82697e9bdb6b\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"24a0c0d6a4527e30\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"902e12d16613f5c5\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"aa0651c42f2b691e\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"4a39467050de3d48\",\"/knowledge-medium/src/extensions/core.js\":\"d9ae8824a1e188d5\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"5e94784edff89826\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"9021d8db16e26a94\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"1724461ca115c251\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"1a401f6d2b752ae6\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"d589e6e23169ffe9\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"a71e76ee30b7059f\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"ca53b5f5de02c836\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"c45c7fbc7ee65774\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"a183b88a017a440a\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"d50861592cd6a3e1\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"9aa2a87196c807ff\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"089f9165c476af2a\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"2970490e57bc3c1b\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"7809f8a7e3f5bd62\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"38c402d56a6287ea\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"86a51f2b6d7f3514\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"af13cbc685b50c78\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"aded3b9372323989\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"ece3cd913eae6409\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"fa270b0a3653ac2f\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"c5c39d37ba083b09\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"fd52fb61a094a46f\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"c1b6b5a8fce94353\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"1d359246235382bc\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"26e7c4a020940680\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"3bf5bde6989cb441\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"0a0b54a15f284022\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"d6f8183e0c72211e\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"6c091078391471c5\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"4025c041ed1ec0d8\",\"/knowledge-medium/src/facets/facet.js\":\"8ba9e924912d00d5\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"a50261b1209bfc49\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"5c773e2ed954725d\",\"/knowledge-medium/src/facets/togglable.js\":\"40501c07ac4839b7\",\"/knowledge-medium/src/facets/variantFacet.js\":\"e9fa297f8dfc7473\",\"/knowledge-medium/src/facets/verbFacet.js\":\"152a3d15608d6f86\",\"/knowledge-medium/src/hooks/block.js\":\"3e26fc48cca91eb3\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"13626a83257e46d2\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"bba16d8f030129b8\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"bd4cfad9698243de\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"af4761f556dedc8e\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"e262e014e90424a1\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"a62405f787e8d679\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"b89b76f484f53304\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"9657733da2ebd10d\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"9b67d908968e6e7e\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"5a984084ac632949\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"dc4ecd26f8263424\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"e5a2f48bcf9bf757\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"d9a4a398c992b0c4\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"777101a8e33678c7\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"347fff4941ba4a91\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"980f24fa1c1633b7\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"c85825abc100aa13\",\"/knowledge-medium/src/lib/utils.js\":\"6f874f7762a79455\",\"/knowledge-medium/src/main.js\":\"16da34fe55f796cb\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"04ab88a81abe560a\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"0811da62212fe1d1\",\"/knowledge-medium/src/markdown/context.js\":\"0ae2c15a4a026cfe\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"ea3449a347548acc\",\"/knowledge-medium/src/markdown/extensions.js\":\"4a5cdccf1d5e1cbd\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"1c12ce5f2d6f5cd6\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"a36596de4279218f\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"5c7f37e3807c7855\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"8f9290b6a23bcfea\",\"/knowledge-medium/src/minimal-editor.js\":\"bb7468173f37c4cc\",\"/knowledge-medium/src/paste/armedCut.js\":\"ed23f86efef650f1\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"ba852e42f873fbee\",\"/knowledge-medium/src/paste/clipboard.js\":\"157d7bf2f850c095\",\"/knowledge-medium/src/paste/decision.js\":\"19a94e48713aa158\",\"/knowledge-medium/src/paste/operations.js\":\"1595b8e3f7fd0a04\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"690dd62b34f7a307\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"866005c61bfad528\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"202c9a19a6f4337d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"546d5824444770ba\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"a4d87b5f9fb8e708\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"7534d2875bbb9d20\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"d4b59f65c5e2d2c2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"3ad933a48a89ee9d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"6e610f578e6cb984\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"6d6da68fcf281e3b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"3d9127a99dbef5d2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"14b5feda2f3a83de\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"83fb29d6cc7a3e17\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"9464550604bfb375\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"0884546daa201733\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"2ec5533616c3a8bd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"241c8200e527500c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"cf0da4eaeb07efac\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"9b7f921d72054a01\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"e8f4f324f00fadf6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"cc053e5e5c3fd80c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"8b61d5c90d968d4a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"f30abf752da83734\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"b8297b90b6240fb1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"8cc2a80272a9e3d1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"47baafab65bbba3d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e69dc12a7518de96\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"92b125684bce67fd\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"fa3b043d016df7c9\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"6a57dbf4fa5b4721\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"0b9d9cfe56740058\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"2e5dbf8efdde82d3\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"69670fb614c9dfc0\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"8bac474eefb8c9b6\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"dc1b4cbd18166d3b\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"0638e49d354144f2\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"91c4d39d276e64ce\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"1de8b93d29341293\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d4070251b55fc53a\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"2093aee5806abedd\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"678f9adf5a5d2f46\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"3ee151affe110bf7\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"80b5f1e97715c50b\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"e41c82017611a1a8\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"98bd99f566b9f8aa\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"bce15e291778cf3c\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"a3450aa87c74217b\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"f7251c69576768a7\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"f8077ba30bb67c03\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"9dce22ab063bbf00\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"6158dbf85c125585\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"43c023d309488599\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"95bbc54be286d72b\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"d05944f41afe461e\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"9f5a59f533f6465d\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"e76326f2b79bbf81\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"692a9a3eb7a9c70d\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"6c41b8e78e1647f9\",\"/knowledge-medium/src/plugins/alias/index.js\":\"7a8184223ad87a96\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"afd1c04d6663962b\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"cb3a3b3222cc0abe\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"d66945e68db9716d\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"2810bd7fa7fb8f5a\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"df6bd46ddd448082\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"0849ed32643342d7\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"fcfe851693a7c8a1\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"ae5df8001972dc12\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"5a335a9b8b81d33a\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"88e321b5b08cfde1\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"6f0de6b79521e8d0\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"2cb4db5aa4818e61\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"2b5f0690006b4c44\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"fee840f667ed3eb9\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"a42780d7644131d0\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"f74ea9fcc1cc475a\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"4f451fb0a1a27d0a\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"e43c84b04ce44e7e\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"52985083e561442a\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"33fae9e24de9462d\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"5fd7f5dba7ac8490\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"eeac22526d39d925\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"d372e96a5b5c1538\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"bb3fc4dfead6959c\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"74ceb7e4ee96aa78\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"b8cbb87802da0029\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"963f356041f4fed8\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"2e6141c252402a83\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"c09beddb1eba908b\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"55f97538796e8e68\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"b385b3f26be82c54\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"3c7d5a9f1ff60c96\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"5cc9d7ef1addaf81\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"30f5888939b89815\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"16804f2fd2f32022\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"8639c40a299e715a\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"9398e84140b1a559\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"4b71df0521b21db7\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"99a4e3867ed9a1b7\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"79e131ccee34b832\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"a8e6b0feed15e989\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"f7b61420050a81c9\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"6b5b6c3c52f305d0\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"7c495acadde91b44\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"91aa0fde8c632f25\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"55f3d18d7e890e15\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"1d996473aaa45d96\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"79fa5c0cf9a54849\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"f150797a81eed0b3\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"ee8e2ce09b72fa22\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"9c755c4c3d81fbc5\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"ed10aa6a61aafbc2\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"2b8b37e19ae1ca93\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"50b5d00401dffebf\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"de76497332813cd8\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"66736d1969659d14\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"51859b2d371d4d83\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"fc1e51808581ad84\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"6337143f281c6d24\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"1dbf89828b39ad3b\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"8ce15a6b908ae139\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"0c8e8dac16692609\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"b45b3714bcd2cbe4\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"67ad75a5a60c4f50\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"ae9e6591edccb286\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"110fe6bddd6f5fc7\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"4c00bc40206dcd11\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"25b61c0f52b11840\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"5f5cdb430265e33d\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"281ff6e9f148c54e\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"93a9e4db7cb11ea5\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"9677c15142d43a5c\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"c7b13c80f7a65db3\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0debbf723354334a\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"6db3052bbbe41e46\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"897b043c688709f1\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"9ed5059ad8a42b32\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"ff98f112dc51f1fe\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"0eb86cafc970c38f\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"8de523e00845e0d3\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"ad391520052beb37\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"79a6b64de5826431\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"37cbafc47617648a\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"75943f8897d5214a\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"66043e8304ea7577\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"095f4062d7b87e0b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"aba6e19cb32eb271\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"9c40cedcd6504a9b\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"839454ff399a3448\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"5d2afc29fb27baad\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"4dd7819d7e259112\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"1053d85701a96c0e\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"aa13a8398cf58b98\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"fd61e2c6efbe84ed\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"0a25c4d310a0e952\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"4418ab2de4c85b84\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"db4783f7dda9b954\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"59042bb6a57223f1\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"dedc819874152e93\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"1d6d89a0525a158d\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"91af382aad20a912\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"aff1403b2d279bfc\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"05f826fab7fd0376\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"b975b45a6ef9a9e2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"fe564f4c941d56a1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"9c02404eaef98b2b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"db0bdcfb108c9ab4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"17c61d47694a68f4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ec9a25b2b2699ca8\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"3862b22775180286\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"e2bd4aaa577ac7d5\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"541ad0f9e78cb5cd\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"835482bb4b44207a\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"09b02fa09c370783\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"26a5874a702f46ca\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"7b91fb19cd92969c\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"72b52a34998a0ca4\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"3d26c3bf4be11c5a\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"4da2012ffa1533b9\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"eb1dd5809b77c8dc\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"d797630495eab441\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"41915392e4a1bbcd\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"f8cec6c05c7c4ff5\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"7ec8be7cfa8b9ae9\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"0297c3ddde65f388\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"5cfcc8432580421f\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"b8deb18e13f3eaf5\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"2556660b9d4e5600\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"4cbd10f53bbfb78e\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"10d3ea485cf1fd7d\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"ebd784ac67572338\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"c379896a790ec8a9\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"cfcfd7a8575d11e4\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"d78571baa15045a1\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"6c5513c307d7aa8f\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"0312c1a1a5cd82b4\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"b30a52e170ece628\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"3475952284260c97\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"cab32c6cf971b479\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"aaa2b4eee5e9ee0e\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"bf5bfd145016f0d1\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"da59433c4d4435f8\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"6c99df985fba5fe8\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"2de1745f6cf1220d\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"2152f9de34b06ea4\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"8471d44757021cf5\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"9ccdcded21933695\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"bc0b7c3f3d693aea\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"b0b15ea4dd959aa5\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"5d7fcd8bac4f1e1a\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"da1d835941ae0223\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"c4fd8405235fc36d\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"cfbbf353a8b1f762\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"c3f61f6168ac08cf\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"f2add1f09cf377c0\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"4af865977a4014da\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"a405adb727b825a2\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"1d29f3581dbf57bd\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"aec3f3e60f16b577\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"452f469a814dd19b\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"ccd2709f02600ca2\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"bfab65c74d4b8ddb\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"9462aca967daeaff\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"3742826f5e3f7c71\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"5438bc88120d26be\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"a0018f922b41daa0\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"0cd9454d0d8f0de3\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"55e8e3579f89ac9e\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"17da193516078801\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"e973f270d0cae788\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"88ba88c98d790582\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"d54aa68fc9baf119\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"92fa9722cc1a4ddc\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"11d56c4eb1d1ff0f\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"91b043c29afd639a\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"b923b8848c2ccf92\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"3aafa6966ec21f1f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"2fb94ecfce46cb1b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"a5245717c7fbc366\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"e476227391e719de\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"bf9797bf1c0b2ab8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"976d7ab53444ca9e\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"15263deac093b17c\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"aad16e4d64886760\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d088cf41e46a8044\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"8af456106d773c13\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"a6c1800640ffe958\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"ee7a45f851a0d167\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"2f01a0ac881de769\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"f5b62a6fd3f6015e\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"32e7a0268c3919de\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"0f0fd5a30e74cb1b\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"3654e2871e8a3631\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"a9146a0bdab78253\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"0c9518e501116ed9\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"44530d1b3e7a0c60\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"8fb3ae8a01881583\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"0b9c992be05c596e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"86fd6fbcdfd2c890\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"0405882e2ff7b8d0\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"6abaad0f7b86f229\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"09842907e0e92919\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"6e0b8e149c0cef9e\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"1ee4473e0eeadf6f\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"1f1d4ff96a25d673\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"670b70eb2af37a8c\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"760db78faae3efd4\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"07f56e44aeff534c\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"c403b2da772bf5df\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"44c317b189ba1d61\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"8fb6076245a75a20\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"f56a6a6ad7547fcf\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"81f7108741e4a3a2\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"4aabca9ade872e8d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"ec882c4a9265bf2d\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"5c224f86cf4f8126\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"198b3df41f71f63f\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"80f438cb26ef71dc\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"9df0718671f5f5f1\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"05f68e25d330a7c5\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"bde4e4b6765c742b\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"32c78b17a9385b1e\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"74b6ce4d2e9151c3\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"3eaa98c7b3565938\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"d80f924c1722e186\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"61f1c03084556564\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"fe072a4b04b45701\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"6eedc2cb91bdb246\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"c38fd4a3cffb2a5f\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"a6739c4a206dd590\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"b85c0abeec430e89\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"fe47a3efe64512a4\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"6d25bd97615e88d6\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"f3f4b4b999979a65\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"5df0aba610821b57\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"a73bf15a4a246728\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"53df1b51541dd2aa\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"47377f5074317c55\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"52ecb01c7a96ee3c\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"6bf6baeddee37b8f\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"065ed3b8c98a243c\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"422b5b18a4e32422\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"1169aadf777b0bbb\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"462a216394242eb1\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"098d61e65b9d3285\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f898a2b6695d570c\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"12ae03efd1ceeec0\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"61cecfa17d031d0b\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"872bf7d4fd2aa370\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"fb66172f160ad3d8\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"ead4beba8df6183e\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"ce12bdfd63fe8565\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"ad1b10891a076d9e\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"70f64fdba795893a\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"1620a2ae95f24838\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"f177b0ee2ca907d2\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"abdefc6a8b039712\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"76f14576e337e4b3\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"6ab580e5366037fd\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"00628a1d6b144935\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"db5a57d42d76aef0\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"700283c0234b50d7\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"f5bfc244e4109be4\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ed134c59ccbdd742\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"82e94aebd5c5bed7\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"3f2e08d74c9eae76\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"0b61d5de663f0dee\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"7664dab44e22282d\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"eb2f269413dffbc8\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"a3665d91a01a2126\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"82d64a51152e235c\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"e5207c849ac43e22\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"118114608ffe83db\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"86d10ecb36211ad1\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"262fd7cde50beebf\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"662ee9d307cb6b58\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"2b6790475271b108\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"3a0949bcfeef979c\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"47282daa0213243c\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"5814c3b015873ac3\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"98e840051f90257c\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"dce6c1285fa1f3eb\",\"/knowledge-medium/src/plugins/geo/index.js\":\"eb1646ce17dab941\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"590e483992afcff0\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"5635113e6fa542ab\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"c1558621005d59d2\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"0a8fca9e2f4dbff5\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"eee33914651697fc\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"0ac7bb1a3924009c\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"034c8be301ef8f79\",\"/knowledge-medium/src/plugins/geo/query.js\":\"4c0f95ce4ee66de5\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"f58b12f2b92540fa\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"dea38452d6f031b9\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"8d419e7197627bbb\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"4c055f90a729992b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"eea4891b59db898a\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"49fafda1630d15be\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"223e5cc3c223f4c7\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"c6221b12b874aabf\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"39cfeac9158a5c99\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"54a6faaafa363356\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"71ca5e94e5e90fea\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"0d358dde8b3b030e\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"4fa2150bf6d8d2ea\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"57ade5934f9a1f74\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"2113babd57e55f5f\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"4c2cc5ea5b351587\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"984b8c53122400ab\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"5524e0cc7d3be373\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"3954cf6980a08fd3\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"dfa3f0a124a48e75\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"acf82431f1029e17\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"701d53a0229c718f\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"f4dbd34dc893d598\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"258991484863962f\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"35054445a0bf5b34\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"085b7d1ae174687d\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"779e7a3ab1c4b360\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"f58ff4f9583780aa\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"e81b7e189eed245e\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"226baae30335ce56\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"00575e2b91cefbcb\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"98b24eecb986461d\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"5b221ff94bea10b7\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"0a2a6e132a140764\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"3de09405ebda754c\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"bc3b69e143f1991b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"b14314118de5b43a\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"8ea2a0b3e6fb9f94\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"baaa2e3236a5e8b0\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"2823879e3f5e20ac\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"b1e5cf092b58ac3f\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"276259e60405252b\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"21c4aac23a22ebec\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"b60ea1814a3d1e03\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"1e2709d189f8a319\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"95847eb19aec6747\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"e7a3341ab4a210c0\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"efae039114c0dbe6\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"c87320b118b567d8\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"482327a762f54cbd\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"b685e1d9c40f291c\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"8135bdc82fe89f3d\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"eb4fe6076726f6b5\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"88334dca59f01c79\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"64728e48a6eee66a\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"1e71a674e2d23f46\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"4c39767b62f064f6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"6c64d6448bb1dc26\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"9d7aef964eefbac7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"94f9d1ed0d576033\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"02d660dfc23a10ce\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"ed3853ebd8d3f72c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"755df2aaa96d4285\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"2d9ab44bb260e05f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"9fb08fb745189c0f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"c9e6a6ed1ef38e69\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"f4a5ed34bf68163a\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d12647d3c8a5574d\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"8cf9d7df79c1ba02\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"e84c0ab9a3386bcc\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"579227b9a491e9cb\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8965f88db0211181\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"e430d37aeaefc17a\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"8b9587acada663f1\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"270f3319a510cd98\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"430443fa13c7a589\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"0f52e38fd4b97d8e\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"5a2a08dc3a9b7d24\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"e79a5337af62889a\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"21c072e58643206b\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"fb3ca449322aeec3\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"4b06f2ff0ca5cea6\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"9aaf73e3bbb55b26\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"a5d74ccaf997ae6d\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"c68d0d847b7e97f4\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"f46b9ae42b85ce29\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"04c41a0edc422b16\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"10dd1554b2c865bc\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"18b540f51e9b1d2f\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"bc9c9f1bba55dc7e\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"aeb4cbb876613a93\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"15c4bd24f82ef2d9\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"e14b4acda2c42470\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"48039d2778e887c2\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"2fa1689031e373be\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"056a33052f4a0706\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"18e7c17e1b05c920\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"f98079aa09189502\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"4f958c07f405e34e\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"fa234e448617d0e3\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"fd8e8c6f7232849a\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"f558e01b90e48200\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"7ac331e4a85aa604\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"a4dca34c186d5276\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"b6a5f9ca87806ef1\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"736ab29187793f7e\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"196390574dccb61c\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"88bec0f9f2165209\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"c449b6965391f2dc\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"da3a68364757f047\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"94b3f1ebcbe7383b\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"bbb10b462bf21551\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"cd42c9e30292c184\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"7ffc09804e238d53\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"ce6076172941cee1\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"0b9cde0eab242943\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"31f29d5dfc3170bb\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"f017f754816cc3b6\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"1f9b5ffe63d97b03\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"e96c920039bb0d2a\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"911549567777e898\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"8409396d16e7a0ec\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"492e75ee06f35194\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"6369d42b99ed5d62\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"ac2f34eb86bf10dd\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"03dc6817f0369171\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"5d6ac3ae306ee8f5\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"3711178662ccaadd\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"2c8265bb35e92726\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"f59c53fe5492466d\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"7f059c4cd627b091\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"a8f24d0437edf5a1\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"ea1ba5a615612de4\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"331d8ae0079e1474\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"3f42f5507db62016\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"b79e71f7cebbcb2e\",\"/knowledge-medium/src/plugins/recents/index.js\":\"9b84f03168d23894\",\"/knowledge-medium/src/plugins/recents/target.js\":\"bcf9eb8a94776652\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"fd7f7e2b49ef6fa7\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"a9fd83dafb5e5413\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"18a14cb9b74e083e\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"65de292a98e6be9f\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"6913cae00c283ded\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"bff06dcb63693926\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"e326624e638dbfd6\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"2e35cfe80b52153b\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"0369383ce0d1de56\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"2bb2533e27d51258\",\"/knowledge-medium/src/plugins/references/index.js\":\"03e7fd1a82a961a0\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"8e38ea260df030b9\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"4a05a3be476b9943\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"30dadb0371f1dd40\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"f55d9bda2ca1a07f\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"8dd9cc140e686965\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"e5123477316e155c\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"90ded2147868e917\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"7869c5028d45d7f6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"2a49cf805f1cf0e7\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"d21705ceef77b227\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"7ff4e4e06402f2f1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"27bbbfdea96b6464\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"7a8347ef9f8e151a\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"82d7fee27dce93d2\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"050d2c4b6f254041\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"2f05abdb3bc030e7\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"fb685522e0d83ae0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"0d8148628dc2f575\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"d0c8b18ceb56c9bb\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"984a547a66de9ee0\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"7e31614b8d795949\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"e9f844527d928b0f\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"7f3f2b2b1539eff4\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"d5cf07871fa899ad\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"012bd5da3fa31028\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"6c7e9beaf0993186\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"5161d05477d567f5\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"d37886fa9e8a4189\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"f296ae155f92bf11\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"055bba84c196ec9f\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"940a064a9a37666b\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"8b5cab60141367f9\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"bdc2bcccb2dc2f59\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"1baa213c518ebd8c\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"4c060c0b937a13bc\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"ad673e7e2cfb9cd2\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"ea8128a48304b73a\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"a7ccd1013c297e1f\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"888ab52f61d63289\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"737a8f075c0df3e8\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"644e4f8ff5b238f0\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"0261e9566abb6a46\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"906db33dbe98f6b8\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"4d9ee998255ed01e\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"be9dfe403441a879\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"a84f6e44689ec1d1\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"d3b4fdd38621f6c5\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"0cf65fa7a77bbaf5\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"b5f561ec88d6fb5b\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"668871eb56f85301\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"b3b1579dfb195d79\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"d825c8d6f4ede355\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"38566f0d0384d810\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"9ad98534e9fd17c3\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"964e614116cf0e9f\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"5271e190ca13802e\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"1fdb29b73d998e7a\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"8c0ad1c1fac73199\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"38a0a8fca26ace6f\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"8fc63b7110e7cac9\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"483b72c48a9fc8ba\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"d28eba2cb4f78759\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"ab1ed5be256d5ec7\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"ce468e759230a01d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"7268bbd4af064d22\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"a1a98068c2c17c0d\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"ae4adae7546da346\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"866bcde6f66154a8\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"41f478745af63ae1\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"488912a39b3d7ba5\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"33aecb94ecbeac49\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"72cc4337b58e3622\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"12b4e708274056e8\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"df6a7d84685de662\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"d6fe977b84393965\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"1fadc9d89cc5ac6e\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"c81e1755da923baa\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"61f5062700366a9b\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"6b872790178b1262\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"21f1938e4840ec9d\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"f52098e637106d42\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"7681983e1ef3f2da\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"d06a9f3f8718cce8\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"87a2f3e13ec4cdfd\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"b335e056564cc27c\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"4802a2deda8a2021\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"ddb668bade5a59b0\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"e0e9471d698a852e\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"f61c6fd4570a438a\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"ca40c4e1aabe490b\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"891799ddc080bf2c\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"c625418ee19c3bed\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"bd1726d51e26de73\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"df980091946eb9c2\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"8fe421d0499b0d4b\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"1833e9dcf20d50f9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"85ffcb45f449fe54\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"5954fe35e60ecb86\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"e27d60f25ddc3c4c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"22f440504523d59d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"b575d6a6c884a868\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"fcba500b6b8806ea\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"03e4cd9326a81aa9\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"7468c363b05ddfa0\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"be48ffcfee6e5291\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"c078a7dc6ca83020\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"7c2e67e80fbc61d8\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"02975e7cb0c4ef16\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"8579f3a7eb5be548\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"35b925085ce25d29\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"2422f0aa2b871dc0\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"b0a8720b7d1ff731\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"6e62065838777495\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"5f111f109febf181\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"4c98aca16c7736ac\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"a0af3e551500310d\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"351dd9d5837e78df\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"b67b2942fbda65c8\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"dda0967b63490450\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"92ce03ef7ca1bb8f\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"08eb41053029be9f\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"0d800b70285b4a2d\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"9d56731456d127af\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"1d757aedb6d6274d\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e8ca7a5a45fd2d47\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"acbeba3cd9af61ad\",\"/knowledge-medium/src/plugins/tables/model.js\":\"b2adbeedcef20629\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"7d08b4986b93634e\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"97789cee99a539df\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"5317fc25f35d4d79\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"076638b90171bda4\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"e60a1cbf7f2ae6de\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"e48488f7dfabc7a1\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"ac998a1681befbdb\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"c49aa1663f0ef61d\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"7f76211e6ce754d3\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"943ae0ed1a59c060\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"172306b3e443adad\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"90e89baa894ac1ba\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"c8ce6dd5b778e283\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"fcba4d21d62ba656\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"baa8ba45b8ea1c69\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"a5d5dcf16204c7b1\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"94a3e0436cb561b1\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"996d95da00e7d915\",\"/knowledge-medium/src/plugins/todo/index.js\":\"ec75a6e217e48488\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"df484d4758adba6e\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"0705d7d88437bd1c\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"31cad75bd55bea56\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"57ad37fe4fe7f4b8\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"f267186e799e3ab8\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"41d25e285b9b2e98\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"ab8f8e0486d300bc\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"38d0457b8f234387\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"df40bcf3b5c9081e\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"42cac4ce2faf9de4\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"3aab7e93e5d7308f\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"4f3eadeed2447108\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"64eecef5a7a6cd32\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"53e58156efe2bec3\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"55eff2b53af1bbed\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"5d90a714540e8460\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"4c4b5a81cf41d5df\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"cad74e2fc1b9111f\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"48af8a7dd4e34586\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"d3fdb8c2c30cfda7\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"94e19e698769271f\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"20eae93296ae0aab\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"9ee485903c45be51\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"3395c59e4576ebf9\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"10efe3ea32372a8b\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"101383d0df6fe44c\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"a422c82fd694a39a\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"a8b72fde49450086\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"3bf0d915edaa31e3\",\"/knowledge-medium/src/registerServiceWorker.js\":\"c1924e0acf30cdb9\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"48c20f135a2d3500\",\"/knowledge-medium/src/services/accountSession.js\":\"ba0eecd10b8ef7b3\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"2988491ad15db7df\",\"/knowledge-medium/src/services/authStorage.js\":\"6d406f7a61a6d508\",\"/knowledge-medium/src/services/powersync.js\":\"3affb13663f07691\",\"/knowledge-medium/src/services/supabase.js\":\"d09c2e66c6586bad\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"7f02334dcbb45f95\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"20beaac1d0686b9c\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"ae8d988305710de1\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"e52e83f1534a2976\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"20d1cf0010aa7e69\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"211efa4359e566be\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"439adedb6fdc0b36\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"d0cce6d2606941c9\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"f011d8045d885c6d\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"b46358f1adab43e2\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"6d815c5440cc5c94\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"3a7b5822339c1765\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"d1accb6788861978\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"4e1fdcde34d0af7c\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"d166e6432d1cadc9\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"fbf010f54ee81daa\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"77e59d34d7ce9899\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"b64e7d58fd503637\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"b97da2d389b9eec2\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"95bbb64963a12dd3\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"fdb144b0599e1c32\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"007fe6c950f08bb7\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"36f82b381dd59075\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"051cc01fa9d56418\",\"/knowledge-medium/src/shortcuts/types.js\":\"56e3aa83c1c409d3\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"8dfea667e4054339\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"7498eb0e131cb402\",\"/knowledge-medium/src/shortcuts/utils.js\":\"5e88f9661e7f9202\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"804d26ead2793c8c\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"3c1c70ecc4a930c5\",\"/knowledge-medium/src/sync/byteTransform.js\":\"937e7fa96804ad9c\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"c4cf341201708f9f\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"e7de3e295a020950\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"06d038ffcb253ac3\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"79cf923a4d206d19\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"7834dfc696415433\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"e05f2a10f8c02c93\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"169c1ecda5b2c410\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"d839937b02365ce1\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"daf5b9da02116e55\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"450f9d649a1b8654\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"f1ae80b1b6accb93\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"98bb9df80d8dc3c3\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"c9f7e8b0122182d8\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"c8e789482c77cac5\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"705db8b1aaba2928\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"6fe94239a1f734d5\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"3a26323d0503e220\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"356de2c67a5d5dbf\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"691dde6a81a1cea1\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"d1e5aeccbcc1859d\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"d9676db4325d0816\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"7768c0062d4634df\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"0f18951937da94e0\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"dc8d13bdce96cf02\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"538ea7889b351dc9\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"6c244540a5762795\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"26749e5981e24fa4\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"f33c2057c642b891\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"948d2bedaf809dee\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"c46dbc537750de1a\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"d0d8c7be4f2373a7\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"f7be1c9502fa6857\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"f1272546b6396711\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"f008ea2cf1bec74a\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"6f0d93d0c513e7d7\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"35b5ced933b8a530\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a9170d008eb38cac\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"f084328fa432138a\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"0610a5acbe54d039\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"b88951709c2d8f11\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"a3d97f56ccd7565b\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"a93c20000c8d1f0c\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"a0d7945882f64a28\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"b453528cb84e6bbb\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"0a7d820d7c8c47ad\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"0500249f3b08e567\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"57205f7340f7e856\",\"/knowledge-medium/src/sync/transform.js\":\"2ff14523fdab5415\",\"/knowledge-medium/src/themeBootDefaults.js\":\"b32afe6da28d9584\",\"/knowledge-medium/src/types.js\":\"7a6a3083c0e36983\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"f36646ec10868ff2\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"73158ead42891f6e\",\"/knowledge-medium/src/utils/array.js\":\"c03f65d8d17ff3b0\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"b3ee358beed6f308\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"a734cd3cd1053f25\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"1569c7b1ab52aba8\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"419683f21e62d48f\",\"/knowledge-medium/src/utils/callbackSet.js\":\"1e2603f1dc645fbf\",\"/knowledge-medium/src/utils/clientId.js\":\"69347960f3ce4dcc\",\"/knowledge-medium/src/utils/codemirror.js\":\"94d224bc189cb48b\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"ab9d81339303268a\",\"/knowledge-medium/src/utils/copy.js\":\"93ac431bec51027f\",\"/knowledge-medium/src/utils/crc32.js\":\"fef9792a42b26a1b\",\"/knowledge-medium/src/utils/dailyPage.js\":\"987bc6d6313553ee\",\"/knowledge-medium/src/utils/dbForensics.js\":\"55afb7b9fb7da3d8\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"5f1b895f252e3ce3\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"df832349ddc125eb\",\"/knowledge-medium/src/utils/dialogs.js\":\"efefeebeacfb02a1\",\"/knowledge-medium/src/utils/dom.js\":\"dc1f861de069ad7e\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"45e2cf00a6693f82\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"e1a71fd98eed57e7\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"ff2258dc308a306a\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"50c9d15a87e4be7a\",\"/knowledge-medium/src/utils/flipSlide.js\":\"fd38ed04297ea728\",\"/knowledge-medium/src/utils/fnv1a.js\":\"07f6f2bcfbf4fe18\",\"/knowledge-medium/src/utils/formatBytes.js\":\"5390b5ba5da1bf55\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"24de103d263155e3\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"b3a8896605427574\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"379e52be717e746d\",\"/knowledge-medium/src/utils/importFile.js\":\"49b3fcfcd3aba792\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"8a59f007ca7dd8e2\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"a0d3333c56506d2e\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"91100f6b8c3f60b7\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"49d7cead763ae5e6\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"c09a12c40c44ee48\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"dd8f7ecf61d4c603\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"7244ca81f908ab7c\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"4a933df52af38f86\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"efb6ab41985d21ee\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"5fc7557627549087\",\"/knowledge-medium/src/utils/markdownParser.js\":\"80755e814143a3dd\",\"/knowledge-medium/src/utils/memoize.js\":\"2a2b07a99083ebbf\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"10b3c081b9f77525\",\"/knowledge-medium/src/utils/nameList.js\":\"34ffc9cfd40e204e\",\"/knowledge-medium/src/utils/navigation.js\":\"b1d1a386de6647ce\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"9a02ad7d7b1079b6\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"38d7cc6489260c77\",\"/knowledge-medium/src/utils/panelClearance.js\":\"d8614813c395d0a9\",\"/knowledge-medium/src/utils/panelHistory.js\":\"2f510f360a342428\",\"/knowledge-medium/src/utils/panelLanes.js\":\"1bcd1772d70b616b\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"3c77950485a9587a\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"7c0ebe9ee01fe993\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"f92bc66c97914e8a\",\"/knowledge-medium/src/utils/platform.js\":\"e1bb8651167826a1\",\"/knowledge-medium/src/utils/pluralize.js\":\"e6a9488522c4fb70\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"b2c1e12594f6c1ea\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"21fa5da2850d096a\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"ff7bd39d621bdfef\",\"/knowledge-medium/src/utils/react.js\":\"f2b1fd04d9cbaedc\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"894ae410f0d6656c\",\"/knowledge-medium/src/utils/relativeDate.js\":\"a1d33755c185976e\",\"/knowledge-medium/src/utils/relativeTime.js\":\"73103e1ef62df4b0\",\"/knowledge-medium/src/utils/renderScope.js\":\"bdcb5eb434d087ce\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b1231734b2be2e26\",\"/knowledge-medium/src/utils/routing.js\":\"aed409364b8be597\",\"/knowledge-medium/src/utils/safeMode.js\":\"20893b96efbabd37\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"b709d08a94c3f50c\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"256c0dc9836d7e43\",\"/knowledge-medium/src/utils/selection.js\":\"4ed93bf7446f400e\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"28086e7c0a98d5ad\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"6e3068e849c8d440\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"8b9279ee1a1e88b8\",\"/knowledge-medium/src/utils/state.js\":\"d0ae2411a387a128\",\"/knowledge-medium/src/utils/string.js\":\"59bd985effe68700\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"2d92649a25a6f1d9\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"f6052935eea5f064\",\"/knowledge-medium/src/utils/toast.js\":\"38836b36f92e3171\",\"/knowledge-medium/src/utils/toggleStore.js\":\"f61daed9a1bc6c34\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"c9b47d07449eaaab\",\"/knowledge-medium/src/utils/userActivity.js\":\"2a3c2bc2e53d0b6c\",\"/knowledge-medium/src/utils/viewTransition.js\":\"db5bb4b122bb3b15\",\"/knowledge-medium/src/utils/viewport.js\":\"d818699bf278f5c3\",\"/knowledge-medium/src/utils/webLock.js\":\"c42fc9a090bb3001\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"3cb9f00019d74b28\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"2e74a85ee5e8378f\",\"/knowledge-medium/src/utils/zipArchive.js\":\"90e5ce871b459686\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"c41d5f7d2f0d373a\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"8e88f168f7a7e365\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"d7abf57357530ae8\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"c103b4e2a18cfcc4\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"a6a7a71a0d64ffa8\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"f0ed388a95ff6083\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"67c982ea4c1fdc17\",\"/knowledge-medium/src/vendor/react-dom.js\":\"b0025b17fd1da3f4\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"a3f9c063dd7bcedc\",\"/knowledge-medium/src/vendor/react.js\":\"84a4d62e3a54c2f9\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

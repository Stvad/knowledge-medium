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
		buildId: "947e5b1f0dd0-2e7f6bf6",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"7dd2ae24b106f9a6\",\"/knowledge-medium/index.html\":\"7dd2ae24b106f9a6\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"7599f0088f3bc2bc\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-B7FrRrnM.js\":\"4e8e6f7742fc37b1\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"fc7a6ee869983931\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CfW0_3Q6.js\":\"46c907622b7bcf50\",\"/knowledge-medium/chunks/FacadeVFS-eIZNQfKy.js\":\"fd0a40c1058b2921\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DPBZSniM.js\":\"88bba137b5b1a7e9\",\"/knowledge-medium/chunks/MemoryVFS-B2wNRIvB.js\":\"e0f15a1ed9be2f6d\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BJ2XFmxt.js\":\"025319d44839f611\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DT4fCjH_.js\":\"ff2d074841ef45ef\",\"/knowledge-medium/chunks/Preview-ClXE6X9W.js\":\"cd6b9481345a7de2\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-CqreOWT4.js\":\"e93aa9ba77c78fec\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BA-JT7Gg.js\":\"aa3ee08a4fa72d3f\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-BbrjYrNK.js\":\"3734d8aa382375f2\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-25afwf2M.js\":\"51c729b2ede8826c\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-AcUrqOmn.js\":\"9ea1893512dbbfa8\",\"/knowledge-medium/chunks/react-BKSGDyHv.js\":\"fb87380a6c9f434e\",\"/knowledge-medium/chunks/react-CFF_eyQ9.js\":\"3f1e22165c560e27\",\"/knowledge-medium/chunks/react-CepgvAo2.js\":\"f63cd20daa7b4ec4\",\"/knowledge-medium/chunks/react-CrC1PTLA.js\":\"ddebcc302bec6ae6\",\"/knowledge-medium/chunks/react-CvjWlHTo.js\":\"1509f2971d0dbee1\",\"/knowledge-medium/chunks/react-RlK4wgNu.js\":\"b78d6ba8af889036\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-C020HgQ9.js\":\"ddd2557dbef0f156\",\"/knowledge-medium/chunks/react-dom-server.browser.production-J3SrLTd1.js\":\"813174bc8a80e31c\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DGHR7VX5.js\":\"88dda8ce721dc3c0\",\"/knowledge-medium/chunks/react-mLyVeeiT.js\":\"d9ceecd1db3908cb\",\"/knowledge-medium/chunks/server.browser-B5KdEY1P.js\":\"4d4c09148b533b94\",\"/knowledge-medium/chunks/textarea-Cc47Ulqo.js\":\"27eac192967ceec5\",\"/knowledge-medium/chunks/ui-Bm1fdxUT.js\":\"651c146c38654cb0\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"019432e060d7104a\",\"/knowledge-medium/src/appUpdate.js\":\"588dff5be2032213\",\"/knowledge-medium/src/appVersion.js\":\"3827654bdd7ee732\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"80610952d53bb69c\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"92aea452ee3de5ba\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"a0889577db20cbec\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"a2f6f344cad2abf0\",\"/knowledge-medium/src/components/BlockComponent.js\":\"188b9717dbca614c\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"b24cf060ed033bbb\",\"/knowledge-medium/src/components/BlockEditor.js\":\"cafedc520375f611\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"84e65822afbe5349\",\"/knowledge-medium/src/components/BlockProperties.js\":\"fb0d54bf3cfdb4b7\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"aa190c36b2c4ac27\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"eba7ee54540f4169\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"3ce53559d09651d6\",\"/knowledge-medium/src/components/DividerHandle.js\":\"0c35e5a8501cbd43\",\"/knowledge-medium/src/components/DraftEditor.js\":\"daa6a722eb358659\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"79aec178165c8ff8\",\"/knowledge-medium/src/components/GutterPill.js\":\"4184045e78441c7f\",\"/knowledge-medium/src/components/Header.js\":\"5321e435465ce5d2\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"736dcd7b0464425c\",\"/knowledge-medium/src/components/Login.js\":\"e178c4308c17941c\",\"/knowledge-medium/src/components/SourceReview.js\":\"79a2bcc56f027fda\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"c7364fa6ca4a9e24\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"cff991936db36723\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"d1e2bebee672c118\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"db4f67a8ddbfcebc\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f41e32ebfc62e9d3\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"e8056ad1702fe5b3\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"74903b264c382b74\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"897a3d121c886d47\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"4fbd085ffe237204\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"85904eb377f4d984\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"62ff6d5622048fba\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"95ef4f5b8d57fa02\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"95fd3012bd15aa44\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"d0f36f7b5ec6edb1\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"74bf941d9ebf79c9\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"d8f86c5fc3f868df\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"a0e14c3a08ad7bf1\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"b17b5e55b476ba87\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"f2dd20b688f2d53e\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"39d7ff68d228f401\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"f8c6a324b2e5c8c0\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"0ba4d6ecfa673739\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"d34f0bd5a49a63b8\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"4ebd3471376a5bef\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"e35494609ca1a57e\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"03dc89999d8d788e\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"d7643ff059c17323\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"78d0521ad1dc0f13\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"ed13bf43547beac4\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"7d5fcf5b14a614b6\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"c8ad3511ea79481c\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"401bc11b4cb56484\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"40ceaacdd9972d6c\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"4c8c39971b138740\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"81c98400b97858c4\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"b6ac9728924844d6\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"b9967ce724b01a42\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"0e23771400fa4872\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"fbd9ca829cc6f514\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"7dcaadd5114177d4\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"8ec9dfb6ad19cb38\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"5f7f41deb2261efd\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"0692d9e335380906\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"a45335a40a6c3b06\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"2d1fb60e527d2ce7\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"e9331de55e4873c2\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7041d15b803e2ca2\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"8944ebafea34f549\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"96b520c7eddb0436\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"c1271f4d6b7675a8\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"f36192d5bb05f154\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"9874bf0f23bffe9f\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"078816a5588660e9\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"80297236979d56dd\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"3b9a5c2b18ceb7bf\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"89b68ab0386a8661\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"59fa577c2bc51e08\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"66499e64943c9a91\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"3246e6a6f3bc6f67\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"94348d424fbc5c23\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"af1b6134fb52c434\",\"/knowledge-medium/src/components/ui/button.js\":\"a1430b7e188ccbbc\",\"/knowledge-medium/src/components/ui/card.js\":\"5d6fb5cec17d946c\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"3d2488b5acdc747e\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"bc9ca51be79301d3\",\"/knowledge-medium/src/components/ui/command.js\":\"2df2477e1e7624e0\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"8219b829ddb4b702\",\"/knowledge-medium/src/components/ui/dialog.js\":\"f7d9511111c4cbbb\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"1f4df79cb7d2fc51\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"7d062387afcb0fe1\",\"/knowledge-medium/src/components/ui/index.js\":\"d484944fcc9cf7eb\",\"/knowledge-medium/src/components/ui/input.js\":\"6e19fd89be3b5eb1\",\"/knowledge-medium/src/components/ui/kbd.js\":\"614a801c2388b46e\",\"/knowledge-medium/src/components/ui/label.js\":\"f99b81a76f371ef7\",\"/knowledge-medium/src/components/ui/textarea.js\":\"c13fe1d5457a0382\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"34c13bd585ee59c5\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"8f0e7e5d8892f3ca\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"3c49557065b5e5c8\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"f9b1fee8685e817f\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"fc35413876443de1\",\"/knowledge-medium/src/components/util/error.js\":\"f497d6469ebcaf1a\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"10ed0faa2c8c11ba\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"3104397707b05456\",\"/knowledge-medium/src/components/util/suspense.js\":\"a11f9b171ff2124e\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"574008b8357bb0ca\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"c083c37dbda1988e\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"5936aaff9aaaf6d9\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"1922a99fec5a4c41\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"442445c9fe34702e\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"97e6b934c9ef4b8e\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"7eda4dbc92a7c524\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"4efa3a63fafdea41\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"28fe62d700bdfc48\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"90c3a65098a07373\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"4adbf95e4a50b974\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"2851ec8956a54ee3\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"09dea1e0aee9ee5c\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"b7b3b82c6c046787\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"69db375cdb8b8d04\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"145a9f4a7b318876\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"93be3ddaa1bedb7b\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"8d1781d0342137cf\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"5c60011fc19b551a\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"8f8b007d62d9a62f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"8dbe6ef080c55e22\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"2f3a036e08305bf4\",\"/knowledge-medium/src/context/block.js\":\"5dd054e1b3b3655c\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"1d14e453e870f88c\",\"/knowledge-medium/src/context/panelControls.js\":\"4b0a5b263166939c\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"5fab619e36594be9\",\"/knowledge-medium/src/context/repo.js\":\"473e981e26e8eab3\",\"/knowledge-medium/src/data/aliasClaim.js\":\"f14d1ae8ba3722ad\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"4a9faa3745d2537c\",\"/knowledge-medium/src/data/api/blockData.js\":\"801c03a5ad3b5c96\",\"/knowledge-medium/src/data/api/blockType.js\":\"e20230d4bb117268\",\"/knowledge-medium/src/data/api/changeScope.js\":\"f02be27a62ad79b7\",\"/knowledge-medium/src/data/api/codecs.js\":\"ae1f452facbb0d5b\",\"/knowledge-medium/src/data/api/derivedData.js\":\"bd1930b2f92599c7\",\"/knowledge-medium/src/data/api/errors.js\":\"7e31f025f2b2e8fe\",\"/knowledge-medium/src/data/api/events.js\":\"85d2083b8bcf0678\",\"/knowledge-medium/src/data/api/handle.js\":\"384c8a8ef1738702\",\"/knowledge-medium/src/data/api/index.js\":\"bc6a6689bb5bf6d3\",\"/knowledge-medium/src/data/api/mutator.js\":\"884d119fa9640918\",\"/knowledge-medium/src/data/api/processor.js\":\"4dc330cbba649e85\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"d9f556590c62c2ae\",\"/knowledge-medium/src/data/api/query.js\":\"7b47cd2a3a751d72\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"d847519699bdaf91\",\"/knowledge-medium/src/data/api/schema.js\":\"384c8a8ef1738702\",\"/knowledge-medium/src/data/api/tx.js\":\"384c8a8ef1738702\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"eac5a496fc9480b1\",\"/knowledge-medium/src/data/api/user.js\":\"ed807b6be13860a5\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"def756d937d7749f\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"c9aad0d10aa3d9af\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"df82c4c62fe81fe4\",\"/knowledge-medium/src/data/block.js\":\"505346c2a39a5288\",\"/knowledge-medium/src/data/blockCache.js\":\"bc40161a19ece9b4\",\"/knowledge-medium/src/data/blockId.js\":\"2585e3f67121ba3d\",\"/knowledge-medium/src/data/blockLiveness.js\":\"947f3e958d7329a0\",\"/knowledge-medium/src/data/blockMerge.js\":\"bc145c176f5c9a8f\",\"/knowledge-medium/src/data/blockSchema.js\":\"6e17dd737d5a984a\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"16ff98d947b934e4\",\"/knowledge-medium/src/data/blockTypes.js\":\"5a4438f802bca672\",\"/knowledge-medium/src/data/childrenView.js\":\"6f3aac9fbed0a115\",\"/knowledge-medium/src/data/clientContext.js\":\"dc9d99c40519be59\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"9c6247315df607aa\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"b5a78aa4b1139d86\",\"/knowledge-medium/src/data/derivedIds.js\":\"6bec81d4c88913df\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"3cc53bbe4402038b\",\"/knowledge-medium/src/data/facetBridge.js\":\"02427f9dd7d6d940\",\"/knowledge-medium/src/data/facets.js\":\"67b13a610eb0d46e\",\"/knowledge-medium/src/data/globalState.js\":\"273ce6834d1894ad\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"a841a9202eb5a66c\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"4ca9689540140185\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"694cdad77e7a497a\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"19807c1bbe419954\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"6cd3d9d3ce699bc3\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"3dbe89b33a4b424e\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"1457ce7229525eee\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"bc06687c2b35fa4e\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"d9c41c539239dec7\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"91d30466e54a4b42\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"e432966d9fc1c891\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"4e991717faa5a9d6\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"cd9b021311b6af4d\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"02c3cb77c3f32a5c\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"5529b222871e83b8\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"fe19e3333c535005\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"4765a7f57c06f31d\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"3e3d0f8bc6c0bf92\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"abe86625e79f1705\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"35c1f31cc97cd1bc\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"8196c166a081a8f7\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"5d66109d5303c318\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"4cdd5e3cd1e4ebb5\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"3d48c7241008eebf\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"32b150946fef5c58\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"09d16c9e56d3ceff\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"030d4fbdc91ed492\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"7ccf67afdd065e84\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"aa09e5e1dffc54a9\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"bd8019d51925dc06\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"339da6ca371d2ac6\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"1e6f76617859e968\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"19360f07b32c8602\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"4fcfca65b4a647fc\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"a2d49905056ad49d\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"b2771a5a95011916\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"fbf25e47d190b1c3\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"54add074b632af91\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"a9445d4ce952d549\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"7e7f04caecbc1ba4\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"e7e37c4f73e7f411\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"a986f7b9fdb1cb67\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"0c87512c00166142\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"1e9e245bdc56fdcf\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"4b701317bea47d6b\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"1120763569fee708\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"ade02f24eef1d83b\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"cead8110e6e6828b\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"79a2fa4895f55740\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"41e3ed2855a051f9\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"5b124a4d03b69ade\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"e8509a929612ea78\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"2c9e1921a9bf3d46\",\"/knowledge-medium/src/data/invalidation.js\":\"0ece05bdbf8a345d\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"1308313b7246bde6\",\"/knowledge-medium/src/data/kernelPage.js\":\"79479ac86651c97d\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"76c79d6feb10c96d\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"f62ae197ff1384ad\",\"/knowledge-medium/src/data/localDbStorage.js\":\"8cbe067ee474c3ef\",\"/knowledge-medium/src/data/localDbVfs.js\":\"adae0d8f8c89e8b8\",\"/knowledge-medium/src/data/localSchema.js\":\"dca10394fab2ebfb\",\"/knowledge-medium/src/data/maintenance.js\":\"52b946eb6ae23f49\",\"/knowledge-medium/src/data/mergeProperties.js\":\"e8aa21263bd23fcb\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"4e1e1ae9c460c8e5\",\"/knowledge-medium/src/data/migrationsPage.js\":\"2ca715eeb3b00410\",\"/knowledge-medium/src/data/mutators.js\":\"bcbf87f8d3384c03\",\"/knowledge-medium/src/data/openEditorState.js\":\"81a8d5df1281b7db\",\"/knowledge-medium/src/data/orderKey.js\":\"d9e6ce1916529454\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"6704ae84ba5579e2\",\"/knowledge-medium/src/data/outlineSurface.js\":\"5ddf302f974295dd\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"b1ae3db94f133b86\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"810be9589a6cbed0\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"21d45a172e4f29b4\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"d7f43baeb50d2ea4\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"b6ed6a4699a71e01\",\"/knowledge-medium/src/data/properties.js\":\"2a5a26cbdedb2157\",\"/knowledge-medium/src/data/propertiesPage.js\":\"4278d4b09e804042\",\"/knowledge-medium/src/data/propertyChildren.js\":\"718d69670ca52e32\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"c5e3d56b7636a35a\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"a63c632d1756b5f1\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"658ab3529c4c3aa2\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"1dfa95337475271f\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"2066f37d9043e44f\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"d5fe9f5386b24b84\",\"/knowledge-medium/src/data/propertySeeds.js\":\"f1d55f73b682ffc0\",\"/knowledge-medium/src/data/recentsPage.js\":\"99b19301eef2be32\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"76f4257bf47eed03\",\"/knowledge-medium/src/data/referenceBlock.js\":\"b231e778acf63502\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"b03a3a612fa7b121\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"de02bbcb4912a816\",\"/knowledge-medium/src/data/repo.js\":\"b32cbdf2f545e1ac\",\"/knowledge-medium/src/data/repoProvider.js\":\"90ff5801937fc91f\",\"/knowledge-medium/src/data/rowProperty.js\":\"8f7d380599a53b10\",\"/knowledge-medium/src/data/searchFilter.js\":\"156502a775954e63\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"5e3b4f023d7e23a3\",\"/knowledge-medium/src/data/stateBlocks.js\":\"759841cc6a099a84\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"7e7de60f3a2c1c27\",\"/knowledge-medium/src/data/structuralInsert.js\":\"6c55d62c35a5f65f\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"87ce38efe7e10e70\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"bdee4c3acab643cb\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"37cef4bff94358d3\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"14cb3bb536afad2d\",\"/knowledge-medium/src/data/targets.js\":\"6ccbe81cbda33cd1\",\"/knowledge-medium/src/data/typeColors.js\":\"d4ff1ef056945497\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"7ffb9d3ee46c7818\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"d55f3fba69e6e271\",\"/knowledge-medium/src/data/typeExtraction.js\":\"492643c95502faf8\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"c5a2df21117df402\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"cbaf6e5c88b7b151\",\"/knowledge-medium/src/data/typeSeeds.js\":\"e4748ef295c7d405\",\"/knowledge-medium/src/data/typeTagger.js\":\"c9b2a15d27f7d635\",\"/knowledge-medium/src/data/typedRecords.js\":\"768d152a324bf52b\",\"/knowledge-medium/src/data/typesPage.js\":\"e6ad41232db6ca05\",\"/knowledge-medium/src/data/userPrefs.js\":\"8d71eb68e3363c70\",\"/knowledge-medium/src/data/userSchemasService.js\":\"d7073741db11e12a\",\"/knowledge-medium/src/data/userTypesService.js\":\"c1001c3d7ae109ca\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"12945842712bd133\",\"/knowledge-medium/src/data/visibleChildren.js\":\"41ebb9a407745645\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"7247b913f4b19554\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"767ce4dda5c88793\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"d829e63e76dcff6f\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"5c0fdcae978ceb94\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"d251f0052894fa2b\",\"/knowledge-medium/src/data/workspaces.js\":\"e9cd43cb34ae836e\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"a67ccce0f9b53856\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"696efe2b6824e5be\",\"/knowledge-medium/src/editor/atTrigger.js\":\"f63241a87d9490b2\",\"/knowledge-medium/src/editor/autocomplete.js\":\"d811323f02da4543\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"9c97367c8242821a\",\"/knowledge-medium/src/editor/contentFlush.js\":\"94b4a9e2db7bbedc\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"e3dbb9f4e112af17\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"f8124fcd5786662c\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"1573e30b79249557\",\"/knowledge-medium/src/editor/insertImage.js\":\"babb87ff505c8ab2\",\"/knowledge-medium/src/editor/openReference.js\":\"e97d64a924f45a8f\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"f7a1d0bbb00ca1a1\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"9c39f8f6ed07bd62\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"7271c8741b32915d\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"7daa6408e77f9439\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"2a5bf31308084c21\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"707e8c8f72c5b52a\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"6218824819c612da\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"d4ab9ddfb152c15b\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"c23e443fbb2f8211\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"5229337a175002a5\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"fc2d40ba196df155\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"38d6563fd616fc22\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"90780dcf450052f3\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"88a9009f5da989e4\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"e8efac618ed6fba5\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"6409b74e359d5325\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"fe369efa4ae9a21d\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"f49ea33f83f1f84d\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"da5fe609aede500d\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"31f95e47bd4e9b58\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"6f0f671a0c22bb87\",\"/knowledge-medium/src/extensions/core.js\":\"1fcfbca8dd02aa68\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"ab2cc82d57a3936a\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"6a94dcd74596de78\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"4fc4d48c01fed0dc\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"8bb0bb244da1842d\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"7734c64f2932e91e\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"c392ad15e6bcb566\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"c1b26e9ce43d95f3\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"c9da897d112234b2\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"afa134356fb62bc3\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"c07c1d5024e407d0\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"e7dea05c8c1c5224\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"f4de9ed5260904ac\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"940ce108f8fbe0ce\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"d10f3bc21817fdc8\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"275e7abd4722445b\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"f30999d60e20ce3a\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"f4d840a49e740fa0\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"f1b0af787b523dc5\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"a047c3ea4ee18bd1\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"f1478151188d2805\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"fd6c7754793e9e77\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"dba87e35fad85a9b\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"2263494118b8401e\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"c1a6e6dd351be9e6\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"5efe21ace8d6f9f9\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"e1971b2230a7f016\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"9b3d35a1daf0b30e\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"d5ec731a10df2f9a\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"7a76dbd4ff558c18\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"febdd457ff24282f\",\"/knowledge-medium/src/facets/facet.js\":\"c020aee949d3de7a\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"0b0be8b9c85c5292\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"d39bc84d1853dbff\",\"/knowledge-medium/src/facets/togglable.js\":\"d8b35d54eedf30f2\",\"/knowledge-medium/src/facets/variantFacet.js\":\"4fd7777fdf817998\",\"/knowledge-medium/src/facets/verbFacet.js\":\"a56c62931d02ed29\",\"/knowledge-medium/src/hooks/block.js\":\"d0e0738a07f35291\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"702ec7c36b9af94f\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"8760974f32f3eea6\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"f6f43b1c492c322d\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"27412626567b8c8b\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"1088e4a8372e2efc\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"1a70ed243ac17fae\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"d819150e19756b17\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"44621f5c31c735ac\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"adc187026ab7075a\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"0afb15374bdabe36\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"a6fd89215181ced8\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"b5511e0c8bff5132\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"7ee0c85f881a7215\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"f167d139de185958\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"58042d4c4011bec4\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"0d9f35c0e0128730\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"e38c86126130250a\",\"/knowledge-medium/src/lib/utils.js\":\"2f8de8d4407c2c72\",\"/knowledge-medium/src/main.js\":\"529a0d7feffb9344\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"07e0a7338474671e\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"8a976b1c4009ce1d\",\"/knowledge-medium/src/markdown/context.js\":\"3fb266e17509afca\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"023e702e5f966f68\",\"/knowledge-medium/src/markdown/extensions.js\":\"a13074b57ce7f67f\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"56415c715cae86ea\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"3979c1360632df93\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"0dbe303de54fc326\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"2e797176c5ba4233\",\"/knowledge-medium/src/minimal-editor.js\":\"8ee6eef631520e6d\",\"/knowledge-medium/src/paste/armedCut.js\":\"3c711ccc290a26ff\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"01c67b4da06127ac\",\"/knowledge-medium/src/paste/clipboard.js\":\"cfa9c21cc4730a72\",\"/knowledge-medium/src/paste/decision.js\":\"d3c4a0ac151d2dde\",\"/knowledge-medium/src/paste/operations.js\":\"413dfba8e08a8370\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"5fdbfbb6bd42a3d7\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"dddb5608fbe28b63\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"70e00fb65f811332\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"3576f79d19ba2d25\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"cfdadbbb325e98e4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"35baf760af5604d6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"b4254de05486e492\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"bcd095dd6f9290ad\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"0fd775dc49165081\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"9667ced43099f344\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"6c48bf4d1b3cf343\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"f21ace33ce23b5be\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"3f8cc465dbe32013\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"d6b8460c144b2e27\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"0d06ab0c628ff741\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"887ab9c65674d50b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"668786572949fed0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"49abc0e343bfa91a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"c60e4474ac9bc049\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"ff9cafa33e4d279b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"bf5141b885486491\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"cb573c8a05c29853\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"bf36b05211966c74\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"d90b1776bc26b1b9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"fc11a2712f9d373c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"5d105dc70cada022\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"667b490424457249\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"460feefac4a8022a\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"b6fb9f589cfee8a1\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"0dfab61b44df4aac\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"e0a446985c30153a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"1111474b85b8ab36\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"93db1527376b18e8\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"29c6c785ab810a77\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"8518a7ed919298d9\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"2941a8b1cbf30fa7\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"9e5d5169441876cf\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"c30b8f67f5930873\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"f94bf5b78c1fe7ff\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"7b532c87cee8ead1\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"eb4d80bc65eb04e3\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"4c533c4382f6589f\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"a7417f1ba9783299\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"47606ee6e9674bcf\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"d326626c695228b4\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"db77cd3fd07b484a\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"9b323c45dabe4bfc\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"c31992f9de0e1ee4\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"694ac443de9ea62e\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"1764875af9766fa1\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"b7b2daf2e4c6f90d\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"efb51f20a4e9acd5\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"229fc609de348b78\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"10f532aae4d31766\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"b4d463881647d8a1\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"8de603c545807c26\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"3812e51314a18ec0\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"6f06eb6982156962\",\"/knowledge-medium/src/plugins/alias/index.js\":\"a5e2a93ba4084683\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"23c0a20c740df9d5\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"0faaa34d1c189b7c\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"ba6db1749c4fb15a\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"74d168205caaa9d0\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"ef19a2c288145249\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"6e6f1c763e6150e4\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"2dc6d37fb14a0ae6\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"89facebfc2538e93\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"b9b2f70b7b0afe5c\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"f30d36eb2d956cff\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"ffbd56f633bd5760\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"6a1d21af5f24f881\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"db73147c1913bbe6\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"a508d1f49c06759e\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"28822aa7c2331cc2\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"a746b07358df9cf8\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"bfba17cfa02c6b66\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"c9d980f8d62e65c5\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"3ce12e7ec9d98c24\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"d7365bb1d5146449\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"8d43d4d044aa52dc\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"d70b226feb038fec\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"7d8c10e5ba7ea79c\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"d85a95f3d8a1a2e3\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"0513dc29cd74dfe4\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"a9c5ece45054e5e2\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"3c39a6b2ab6e9fd5\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"4bf286215d23d7aa\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"845058bd43e100bb\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"7268fdcb53dc54ef\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"879c90046d5998bc\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"464a66feae9c71c4\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"b41d0f5b44555a56\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"e8c1557911a82a7e\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"622e42332aa270ac\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"aa43f92f955142e6\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"dc2f4f32648d865d\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"0af0297f3e4dc1b3\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"b7682a7aad1a6fed\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"ae6d3ed1a264fa77\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"c7990b03fe629f01\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"c59fbf10085a6cea\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"8825f021457cc855\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"aa05857f3885fca5\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"043654d290ec6b97\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"5314ee35a6d2450d\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"68dad75b60525d96\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"a69d0c6ae493df68\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"3e99d681fdc8e860\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"8b20364e0bd5d770\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"60e8576760d7f742\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"906836e5e3fc14a3\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"843d55c6ad835f11\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c3ccf39f3b41f0cf\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"0445d31a2d78ef1b\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"6a9f649b6b1373d5\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"d9897f242fcc7930\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"83bb967029ad60bb\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"7e800f891f3a9c7e\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ceabea8748067e13\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"f714bcc8bf9bb13d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"06667c8bddad4df4\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"e4e46b8b4e7681d9\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"b7777cacd974e066\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"86ba6aa2c3a67422\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"099a423b24fd1d81\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"3d4a961f736dadc5\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"156b764641ae2759\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"25adc8cf7f1378ab\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"aebd03018c6f5819\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"f238a10d15e267c8\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"d45f4c583740d5b6\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"8acb719b67f940de\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0665a6674ef3e035\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"afcb6ba6613780c6\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"eb5dec8c6d5014ce\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"16c9f0185093f63c\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"3cd16166da819848\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"62f24c8a5d7dd9fd\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"6985b13668997e9d\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"69fc520d0c3bc0d1\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"674581eb1f44281c\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"74b7e8aaa606f132\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"d1053e5c917cafa6\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"b6c9113d21eb80f2\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"0a63dc77c610b28b\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"6f57d40f5fb2fcd1\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0bcf4d0804bc066f\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"64b39d1069f065c3\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"8e4493678ac08a90\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"74ed12db956f9f1a\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"4fb6d790390be969\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"d4ec40580691ebe8\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"eb33c807db376b14\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"1c9e7df021a53360\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"d6742e87ba433ef4\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"f805ee1a311ac919\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"34a3c51f1fd505e8\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"9db0ff3827de0752\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"6dc0cb44d7f55632\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"4ec909dabecda895\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"70bd025061faf261\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"4157fced386d0994\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7e5c5992f957b1e2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"59dd4021adf306d1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"72018c2a5ac91b9b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"39576a3b3b69ce75\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"a99efac0c161c676\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"07dd38a6f50b446e\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"3ab08251f38e525f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"11f59e8b5dba086e\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"4134d500d5c7215d\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"11efc806acb00b40\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"2fb9cad4975761ac\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"b4d024561c721134\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"da6224268b3d6da9\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"0607911710819a97\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"19618b8d1db7e424\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"1250722a6c749bfd\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"908a43a6ab229eec\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"15b6c75104653350\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"2a18c49f3d362d79\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"122b84d2f18eabe3\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"577d1570ec5b3e11\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"d2f19ff9dc7244fc\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"1bc841706e7bedf7\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"bea10464bf73d839\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"0e642bad63662d4e\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"0f030b7102f5501a\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"c605133c1e1aaec7\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"22d2a2a18db6fdd7\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"6ecb7f634a8bbb36\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c6958c0b96083d7d\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"0fa42c468d2075ad\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"0f0fd323400a3951\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"62679b322308ac72\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"75be7295fd2298da\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"b4061502be4698e1\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"34b1875bc616f0ce\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"9d4e90387d9b5344\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e28bf343815dc03a\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"9738a9ab91558895\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"569f7c13a7cb0d42\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"f4e6ae26bf9496f7\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"91152e7e4385f83a\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"8b698bbe258b4514\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"cdfbe7b45d522e45\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"538c7888dfaff308\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"0c206850eb10a736\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"0c422e8891f73666\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"db894f41cf15e25d\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"92eb114c1fca4194\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"c0e38887fcea9948\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"3ed03cfde87a1d8c\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"7691a23a494e32c3\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"869ea4c92ce814d9\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"b3f0d5c06483332d\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"3903fa44ded53efd\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"df3086ad71310c7e\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"aba8a5976677af11\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"3c4b36f1388830f6\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"2be8d0299269a26a\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"374ad883a288f419\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"87e9a9ca31390bc2\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"927a55728bc5c0a7\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"bd5d26bbfd8c365d\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"33a62c5d3da59a24\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"abc0f041ade1195c\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"e820fd47b9694f69\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"2e7d5240700d80f6\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"f25d1d8908a47137\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"9b65500de66c9f7c\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"5fb5178a5e12b2fb\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"bb6df514e2185b93\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"59b60568c5266123\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"b23cc42140ce0e8d\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"ac4e81e2c096c4a7\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"18ab7471733a509b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"47101b6801ba9b97\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"bb3bac61a67c24c8\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"e91f9dcef8e7b020\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"ff1dfba3441e1889\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"e97667e3345378f1\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"1b6d79cba1780020\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"7f16cd9ca9547cee\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"e90b537eee73a2d8\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"9c81ebd0b2db419e\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"0d67836b2df77761\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"12379c99336e7598\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"3b5b1d44346660aa\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"9d39bdc395d7e15a\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"38a9146efe97faac\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"56e4f21a884e9cc8\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"00218dae1be13fea\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"aeabd0cb04acf771\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"119ffa2498770478\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"b8d3fc1b978240dd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"fa9de3490a046ede\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"51ff797454d00e82\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"7fc883283935740e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"4e69205fbac04727\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"407668b15f65e0af\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"e54f8b010452f3ff\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"24aaaae2f8ca38d9\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"ed63a4eb2216995a\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"2ae4590546fea1f5\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"2fbe8992156854bc\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"755cbdfa543af484\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"db2ffdee9212b086\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"e7f556d824448d40\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"c90b90c92cd43da6\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"c09ab5436061a740\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"25516a3a9b331117\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"8adc56fab5f90c1a\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"181d948fc2400da6\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"f5c63ece21aba30d\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"09e78953828cc8d0\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"ca08809623b0bf2d\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"70a3a7f6faacf3a3\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"57738a384035ef83\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"7646baa135bf2ea5\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"ba3195c828bb8ee4\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"f4b59170babfed0c\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"9a5cddac6c9edd12\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"e9a7cd91f1e03a65\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5cae9bc5eff58965\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"caa3f5fde36cc9ce\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"98f541b7499f8b31\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"8c932788b8c771b7\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"b1eac537681f8e80\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"a8f9611f9b4ebd04\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"00d5ddd60277d71f\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"fec3765ce4dedca4\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"b25380087b49bd07\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"dcbdfe0896207ec3\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"4bbd4cc7dd8aa124\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"fa62865c8042dfe2\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"5389fde1922a0f40\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"e0d205e3118e50a4\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"3198c1a98c86f8ea\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"3ec34b0764be466f\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"b79322d9fb3acd71\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"694723290dafcb38\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"da3d2d285c1042f6\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"39187c1b8c1d4460\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"82663634b4b8dee5\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"edf02328aade0e72\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"c0b9aef19ca57b72\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"d2abe55db4f07662\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"6a92917af28ae1a8\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"d0dae2318accd867\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"68b39e9664f1a7e7\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"6a6fb7c20187ee7e\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"adef65dcad6e43d8\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"8326fc6002780a1d\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"b003ec063269a91d\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"6cc5a9b4d15e8f8c\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"bca5137d82d256dc\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"e7a048579d09aba8\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"82fa95fbcd89c63a\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"5146c0ddbf0dff12\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"4ec1402f470999d3\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"621381f82a6128ef\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"0018ca08923684d3\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"2751a515e5d2c9a4\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"dc8220b20f49694c\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"aa453094762cc6c9\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"219d756af568906d\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"39891e201ce3742b\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"deb36e2c1c792f03\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"fb2b4cde72b16c90\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"9e54b66971c8901a\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"929555e2cf9a8d8d\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"484e1cda26cc3d4c\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"ace3fb32aa9e9553\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"cdc4dfbeb14230b3\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"f7b364844c73a526\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"02054a56335b84da\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"1252799307fe29b9\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"f55df7b382cbf0ae\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"8204d23331e65d08\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"12340c064294be5b\",\"/knowledge-medium/src/plugins/geo/index.js\":\"81a52ea100e328c2\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"541c8fcd0fde37af\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"4dbf3303111bd6f5\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"30e3f142190c60f1\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"12c45d0f09fb22bb\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"cc95b46c54c7aa93\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"6f683179d87947df\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"dd9ed4d5e81b354f\",\"/knowledge-medium/src/plugins/geo/query.js\":\"ed8fea83613fc803\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"b397aac318880c75\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"16c4114373e4987e\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"163332b8700e2f14\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"71effb65326a9cdc\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"f4940bb6120a127c\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"bfecba0e4095f30f\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"12c8d78e0c03f697\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"82bec50055a658ec\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"d45827e08bcc58cc\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"c903f054c462acc0\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"3ba3a46426626fe7\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"8e5333129f064c6e\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"93a5916503f336a0\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"f67d73c477b663f4\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"613163040950c17e\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"630983ebc7e26994\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"f6a161624230d807\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"cc3b6d49568f5917\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"d6db0968fbef6746\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"4fc2672071f18dbd\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"5cf71d9dc24c53ac\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"ad5df90f810befa2\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"385c922d8a18d960\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"ae66c53546188f0e\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"1a23ad0f9a916e3d\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"1c6126321bd35aee\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"516305967ea5a5e2\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"963e380bd11577c7\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"c2abc07a047a9ee4\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"752cef195adb0946\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"9669a19d92657be9\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"e5a0e1a8e2232c90\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"7c86f0b6591266a1\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"0fe215c1022d1086\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"9d8691ffc10b4e2a\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"e6b04a953c34379b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"b187f11d8c3f4ce3\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"c4edebf523e850b3\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"7c5f59823d863463\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"29c91502767d96c6\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"7733e484c221f1f5\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1698258978e6396e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"517ef7f03cec7221\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"35e5b33c7690aca8\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"65cb621e95d5e8ef\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"b5a513b9a397475a\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"23cd6456f4222ddc\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"69476dda274231ec\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"ef348e9687b4f03f\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"df9917546ba629d5\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"7dd1a23837084036\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"c0f52090bb0df156\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"bc4392560420ff5b\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"5dcf295cfb486472\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"aa6fad48f6387eab\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"3cdbcd619c9dfde3\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"096dc8c8487249be\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"58946e8ce744261d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"30c7ac236e458745\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"19a215bbffae6bd7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"e6aaeff3ce53ac98\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"5426e9c52cbd41b2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"d65c6276b8e007d9\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"f22a70cbc940fa9f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"306f04c80288cd39\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"0e256eb17746f99f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"3df67a5aba8d7957\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a65ccdc9b11aebae\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3d0ee19739fa3022\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"04374d9a454e872d\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"bf5ae15204b53d8e\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"6afbf4f665fdf743\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"af1b2b5a6de8a620\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"03f287944c97ac39\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"daedb75e633c421c\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"9e3a4aa899ed1879\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"591df5ec54399719\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"d5144967aa9e1fed\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"43ee5080becb273a\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"c32676b9e36c1c37\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"bb7647692dcd7803\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"76b097b904890267\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"b4b8b8a8a0602705\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"fd37d828c8d840a7\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"6f3a3066453329a9\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"11926196f11bfd70\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"e10adab2731dff22\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"1c179d99fd2ccd65\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"410ebf24293387cc\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"ac4f7141bbdece34\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"518829f68b2c005c\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"2edca17d7eb874e1\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"1752fea43f15e107\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"69266e15d8892a6d\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"9d425ce262d6dd7e\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"d5d4186bc9625a0f\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"77284051290e5223\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"6cb1892b60dadaee\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"6462b5af40956d72\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"3a04117175db499a\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"25b25c3e31989e7f\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"d132e5aefd88c321\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"d91837a23a13a2c5\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"7687d9dd353d136b\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"b281336a44dd0e4b\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"fe172d5c3ee28063\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"0d381917aeb8184d\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"0b68108f1425d276\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"ddf8d18324fe0159\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"47327498220a4372\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"5aa2749e9f4efde1\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"4b12d92d0f1b890f\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"c5e7bbe692282e1d\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"3b82a4e35524a01b\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"4c280cc1b67cfea9\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"ea1fd76a1422f63c\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"d9ff2ad83d2a0fa4\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"7690c3007734773b\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"dc411115bddd1f2a\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"2014b3dd6883ad3f\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"44b7f6ebd30f1822\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"76479a9cdaf8b7a6\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"f6db58e4efbc5d32\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"4d22780bb3ad6de9\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"6e23dc0c043c1204\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"35e17d0727a86ec2\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"39869dc7bbaa75ad\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"90ec4d753e5c9808\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"0e2734c98f315cf0\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"ce1a5ed3844abdf0\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"f04674104a210d4d\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"2d90d062a55f5e61\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"8ad6ac4c89253663\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"0c96a4c1f079073c\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"bde961227ff177e5\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"62b398a7160e506f\",\"/knowledge-medium/src/plugins/recents/index.js\":\"1010f9e239c22247\",\"/knowledge-medium/src/plugins/recents/target.js\":\"ee3bec8446d57a99\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"6af44501ddc6895a\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"3ec1c5b157c26fdf\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"cb8ca4ba2dfa78e0\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"7bd925c78f0783cd\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"6d2c483e43a6ea33\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"b9bff998010212c0\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"c7da2f88eb286642\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"8ad4d7426029dbe3\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"6250671110b5f60f\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"88fcf3ddf8d9561d\",\"/knowledge-medium/src/plugins/references/index.js\":\"f7b27e2173aaff1d\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"a3c4cb7a8d91191a\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"bd6b23040382f829\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"97d3e2acbea5b928\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"bd4c65b4649d3557\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"03ae14f551c80f7c\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"905dacf7937bd5e7\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"76498599d278551f\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"ad6f7e0e07059423\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"8b2ca1c3b7e57116\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"27e7ad32053ae3e1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"ef2c7b24335dc9bc\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"35377b6639bbe59b\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"ebe4c5c91a90a61d\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"ece2b79d0ed0e79a\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"c25c86c7441ce7d8\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"1f92f27d46eb2c96\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"ab6a5203c9bd5a72\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"ca3e534528d6ca07\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"94fa5812115d6c80\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"036f5fe8cc91255b\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"e55b9562c357ada6\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"954de71d943ae316\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"1af57c41d714e5a7\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"cb0cb289fa9223a6\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"f69f2baafa281f80\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"843500f1e15154ca\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"5d21cb39e663f348\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"df9aa9e8c76b12be\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"e7adcbac41ff55dc\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"3336800f5c97d75b\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"dceaa873a767185c\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"849aa16a9dc64b18\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"69486fe04ffda3b0\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"cd84bd218b2f4675\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"7e3cf86f5ef3ec56\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"67d81d23f0d1e372\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"b47781420b66d7b9\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"3e02047640a5810a\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"2c057226db8492da\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"5389f78e8a10338d\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"5a1c959d6ebd7756\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"76703e93c0c9fb56\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"e0fe469dbd8d1751\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"525ce53e12e093ed\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"1d060f9f1bb7ca98\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"482a5ff348d45857\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"69fabb4853a5de7e\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"7bf737d6eda5b948\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"7c42885acf881c5c\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"67424ec0ff1a98eb\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"92010db69e588bf2\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"cc79fb207cf9ab93\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"20af87ade8c932f1\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"258d80bcdd312082\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e7b4a66b20f61d1f\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"0e5021a2b475ca5c\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"830de7b04872da75\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"0d5882338bbc0cca\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"bdb7ec28a7e8f7e7\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"66fbedf73b4fd5fb\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"37eff71793fd767e\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"e477176fb8482a00\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"bab4ce873cc8ecfb\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"ff6f99cc53675d3a\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"7f8aa1070d4ee882\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"f6b8e51985fa6504\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"3d4cff258643d119\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"279b9ea746785047\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"7eb27acd00d1054f\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"d36cbe58a685a6b5\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"3fc8d7f0b8759b3c\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"5930b9c6c6c6f73a\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"5bd6ff7fbd9b2c0f\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"537b655e7c6ad4a7\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"81a426f0bf4d39c3\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"207d534d1ef3a541\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"23d56c1ae252b21c\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"09fe7d4bcc2f85b4\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"7be5da1b9e2a5f41\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"dffb44626fd04f42\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"95984daceda4acd0\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"0082e734ba4af34e\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"c1836c5e29f84782\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"35d8cef13e173300\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"f7e6972d4d27aa64\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"81d0e7cebc24f8de\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"a145df16c0fde2df\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"76093045b202f707\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"5603931320c87312\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"6c8bf03c911ceb46\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"6b61bebb97870a35\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"2d95b6b0649b6202\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"3ef23c943ec0173d\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"6163e226d5522e11\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"e4433d8116900658\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"3835daaa7033076b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"5a9222cb06175e95\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"eec4c458338dd444\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"3d1c55accb28a865\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"c06823ea2fa61ab8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"32e017afac766437\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"02f5c0a3fb20c947\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"aff99eb735a36735\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a5d139d04e31ee61\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"a411c32874f9e611\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"8a9d6131389df0e6\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"fac6437abe8c47f2\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"22f7e3a3673156c5\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ad1c05ca0595acf7\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"6480a90a89b147dd\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"291d4e57ae5cf50b\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"c1fd20186779f1f4\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"e40c2bad665dad73\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"23bfdca038b8202d\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"3a21e50ae23bc583\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"9e78cb1205c66e66\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"e4156863bc086fb2\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"6b982fc7f3ae718e\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"14cf6979bcd4f788\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"66e5437ba09e0332\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"fe323e8e5b69009c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"efe60245e95d49b6\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"e628cb63239f8e14\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"89a437e81feb7694\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e8fa9cea00b439ea\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"a8e159e6b12af9dd\",\"/knowledge-medium/src/plugins/tables/model.js\":\"ae127e720447eba5\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"55f4e070d7a50ca7\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"811bc5bc74de60f7\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"0272bca583d1841d\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"8871233898277a08\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"73da262e7d638eac\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"b85bc495ddc1b6fb\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"ada0a45df1a82615\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"0e3411216440dcec\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"7a8684551f45d9c8\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"d59aad4620c1dcc4\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"a3035f15b8e79a0a\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"c36aba26a6ec7d7a\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"abf84f65a963d11a\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"59acb40543b50748\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"23bca9fa3de9fa1f\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"3b3a81aa4015b823\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"33da4d875874526c\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"d73db589e93adfa4\",\"/knowledge-medium/src/plugins/todo/index.js\":\"af42f47512852d9c\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"d4de7a337414f1a5\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"65a6b6ddde638b88\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"a3c3b9253fb42fe8\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a01f587791e0d9bd\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"dd5c6a3fd28fe49e\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"9548f8900f81d940\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"5f6942f09850c4d8\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"ea9312c51c1c08c0\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"047f853702f4103a\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"29079cda5a0042e4\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"0074818648c662ac\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"1839c65e2aa1fdf0\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"d7078a3467e55e56\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"80ba4d896f8c5bfb\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"577a2af890239ab2\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"7d4f0e6b187e81b0\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"9236b26fe568d6c2\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"58402da524eef8ee\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"ac4273d513876772\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"941b4db94b8bc889\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"477c3a323df29b0c\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"ac2ef7bcb8820e44\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"0ad6430cf4e099ac\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"379ad08559308ac5\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"59bb60311351150e\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"bd099fc8f4800ba4\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"22c2aeada48d1bfb\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"84b9a912a5cbd5f3\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"539de4f8901284b5\",\"/knowledge-medium/src/registerServiceWorker.js\":\"ce9a3d2abbca85f7\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"7bbc2a49f5ef58b3\",\"/knowledge-medium/src/services/accountSession.js\":\"621f5f47b63e6871\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"2a62a2e10e15bd11\",\"/knowledge-medium/src/services/authStorage.js\":\"c877f7dab72a1d41\",\"/knowledge-medium/src/services/powersync.js\":\"23a4d51d9fecc625\",\"/knowledge-medium/src/services/supabase.js\":\"a500a632d4133f96\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"c9d2ab946442c841\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"2d8c17c9da8844dc\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f94e5bf97474baad\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"7171e1a0eda93cba\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"f19ca977d83a7713\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"1740867776eb8804\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"fa9b59a8f533b19e\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"3adf26a97ddf012d\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"26c9b91988c33e90\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"d3394ca72cb31523\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"4b72cb277deceb5c\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"aa8d771bbbf39892\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"3009494138f6368e\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"3bdd9fe9a0f84a7f\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"92579cb615ce35d4\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"5beecc497d3da30c\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"88b62c46dd4bd6d3\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"62cea9a4790607af\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"284304a879e27913\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"9402801853037c75\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"6e9703f85a15dcee\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"8df0657e2b8887d0\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b60f0d41d2845a3d\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"9ec4f88ad0e27adc\",\"/knowledge-medium/src/shortcuts/types.js\":\"bbf7d0d8b382aeed\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"54e0b8492f21f5bc\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"bea58cbcf5d11418\",\"/knowledge-medium/src/shortcuts/utils.js\":\"30c1dc6544f03913\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"dc60066e01a0848a\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"b0fce6c8fc6858a9\",\"/knowledge-medium/src/sync/byteTransform.js\":\"11115e25652fb0a7\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"46f80c7f24aa18c9\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"11d03ee555da7bb0\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"3d9e6bda259d4694\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"d4fa785649eede0f\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"8a36f0f74e62bf8c\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"b29b86e429dd70da\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"bef1ea456f9762b8\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"626eb6aa904de02f\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"7475ed9d59268369\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"4fe420a094163196\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"e46b727ed9d41f7c\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"442590042a56b1e1\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"077ed4ccf2854c04\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"c22e9ca48dc6d312\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"9d7dba45c73fdb4b\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"ded37750bf0af196\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"4d8b5714a8d372cd\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"4b80282af70a1132\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"f6b236ca28ff7318\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"1a40edff5caec99b\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"9cc3bb0d5d4e889c\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"2d8f4e0354eb8af8\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"8de79554d1200e78\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"94f383aca8b8d61d\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"720f7107bd5d23ea\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"2f12f966107ef3a7\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"b1bfc8e9bb4d86e5\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"57fe5458b6578e01\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"23e2beb9aa2542c3\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"2649ef094ebf6b54\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"8505f1dfdc56ba40\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"d0a4904caf6f2879\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"8c4945226e694047\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"b86c5cf4629f1894\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"5c26deae02b2fc2b\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"6acbdeab75ac51b8\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"aa872e113ee8f797\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"833549f67beb6478\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"58220c7fab0e20e1\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"ff24b4c3070355f8\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"2681f0df2171153c\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"b5c797617c209e61\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"187931a4f861846e\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"3b2b6a87f3d27dbb\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"8ea998be2672d873\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"f7d73bd1c376f364\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"b040b79e8b86c83f\",\"/knowledge-medium/src/sync/transform.js\":\"2af64f9b61f2141b\",\"/knowledge-medium/src/themeBootDefaults.js\":\"b498167c09fa663b\",\"/knowledge-medium/src/types.js\":\"39209c5bb7d7e89e\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"1d0fd9482df90f8a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"8511ba1333be01dc\",\"/knowledge-medium/src/utils/array.js\":\"b1d765deeaa1f7c1\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"a7268698b00fbfa9\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"b5b8af5efbde2eb8\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"2de66b272eeaef2f\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"3584b82062e786d1\",\"/knowledge-medium/src/utils/callbackSet.js\":\"75d9e00c27e68d3c\",\"/knowledge-medium/src/utils/clientId.js\":\"4c1b458abe161570\",\"/knowledge-medium/src/utils/codemirror.js\":\"d440dad87ad877c7\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"fe4caf3ab4a8f49a\",\"/knowledge-medium/src/utils/copy.js\":\"29112f18d40a418b\",\"/knowledge-medium/src/utils/crc32.js\":\"1d0e35103cd78ec8\",\"/knowledge-medium/src/utils/dailyPage.js\":\"24a6baef57af0ef1\",\"/knowledge-medium/src/utils/dbForensics.js\":\"4d3268e6a98aba5e\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"54d1fedff473ff69\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"306eda024cda2159\",\"/knowledge-medium/src/utils/dialogs.js\":\"d665b2a0f2e49b19\",\"/knowledge-medium/src/utils/dom.js\":\"08133c66a13b37bc\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"39bff49c6910be7a\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"224845a622fedc01\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"b38b0155ac4d1aca\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"b852d234ebf59420\",\"/knowledge-medium/src/utils/flipSlide.js\":\"9797e45daa86cd3f\",\"/knowledge-medium/src/utils/fnv1a.js\":\"2f1f78a0b38a12f2\",\"/knowledge-medium/src/utils/formatBytes.js\":\"fd5bc2cad0fd469d\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"4a4c39dfe7dc54dd\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"5e0355e192902034\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"fa130d075d8fc74d\",\"/knowledge-medium/src/utils/importFile.js\":\"db0a4e52b452c759\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"f485fbb27b358d63\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"7e349743a25dc9f4\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"ec27bb0264cda574\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"783ef3cf29874dfb\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"a4399e46e87e003e\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"e342165f9650e0d0\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"9d68fbef2098a66e\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"e05e1b300840eafb\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"caa3103764b2d2ae\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"0f0db451f2364b66\",\"/knowledge-medium/src/utils/markdownParser.js\":\"07fdc5e28d88a985\",\"/knowledge-medium/src/utils/memoize.js\":\"5f14e749db6f411c\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"52b5805c3c81aff5\",\"/knowledge-medium/src/utils/nameList.js\":\"4c79abae89bcb813\",\"/knowledge-medium/src/utils/navigation.js\":\"f1dcf905b1e0a67c\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"f35ce0bdb30387b7\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"9dea438110b1cd89\",\"/knowledge-medium/src/utils/panelClearance.js\":\"be3915419f752045\",\"/knowledge-medium/src/utils/panelHistory.js\":\"eb0798e851a6b6a9\",\"/knowledge-medium/src/utils/panelLanes.js\":\"6d47e51b54ff10b2\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"44fbf53911d31e82\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"a3cdb2d467b540c1\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"76ff0a1980c16360\",\"/knowledge-medium/src/utils/platform.js\":\"03946702f4502852\",\"/knowledge-medium/src/utils/pluralize.js\":\"795030541f42a8e8\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"222cc3efbe6a23fe\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"ca0e65f46cf7ec32\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"4c582d9a5a72d715\",\"/knowledge-medium/src/utils/react.js\":\"e1e57dcd95b87d6f\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"5333c03d69879f91\",\"/knowledge-medium/src/utils/relativeDate.js\":\"ea03b1ae406f1c75\",\"/knowledge-medium/src/utils/relativeTime.js\":\"b5c84dca689481c6\",\"/knowledge-medium/src/utils/renderScope.js\":\"5516944b3ed83640\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"7c0f8a1ed2004c71\",\"/knowledge-medium/src/utils/routing.js\":\"5b4581d9ee8280a5\",\"/knowledge-medium/src/utils/safeMode.js\":\"076eba6738b6ac7f\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"34a4c0d0d6ed4521\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"2485b05e353f3d78\",\"/knowledge-medium/src/utils/selection.js\":\"602c766b5f3ddfa3\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"06661390932caa43\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"2431e587efe617bf\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"1be793a0e24cea26\",\"/knowledge-medium/src/utils/state.js\":\"48a58487a2b771d5\",\"/knowledge-medium/src/utils/string.js\":\"4faf60edc1be1b1a\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"479aa12c1262b38d\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"b0759d3f1a76c229\",\"/knowledge-medium/src/utils/toast.js\":\"7fcd67c4393603f9\",\"/knowledge-medium/src/utils/toggleStore.js\":\"ed49cf205481d3e6\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"eb5426eacd1ff13c\",\"/knowledge-medium/src/utils/userActivity.js\":\"ba8cb572f8cc3c52\",\"/knowledge-medium/src/utils/viewTransition.js\":\"fc57ad3b4662ddf2\",\"/knowledge-medium/src/utils/viewport.js\":\"133b202619a51419\",\"/knowledge-medium/src/utils/webLock.js\":\"eac2ed9eb0aff09b\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"406e3ecdbda02b02\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"47410650041dc774\",\"/knowledge-medium/src/utils/zipArchive.js\":\"1e7189df25efdf1e\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"e8bb6019df74c42f\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"4252c0b5e9c095a8\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"50e17897090b2bb2\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"c3f3f6962bbd4847\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"b5e07b2cfd974664\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"48ca964acb599701\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"2359d5b4dc822239\",\"/knowledge-medium/src/vendor/react-dom.js\":\"6526597aeda34c25\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"71cece79fd8d6031\",\"/knowledge-medium/src/vendor/react.js\":\"49f8c1004eac7c7c\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

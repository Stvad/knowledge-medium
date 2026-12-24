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
		buildId: "eae987e24b40-ca248e9b",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"9755895b776ad766\",\"/knowledge-medium/index.html\":\"9755895b776ad766\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"a58bda12f5404960\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CJaCOgQY.js\":\"e3a09e6b714719b4\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"47ded335aa276ef8\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-CFb32eBo.js\":\"3cfe552ccb46dddd\",\"/knowledge-medium/chunks/FacadeVFS-mJI9StSy.js\":\"449f43ae99dd2b40\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CkNBIw3q.js\":\"ffeb99e47aeda688\",\"/knowledge-medium/chunks/MemoryVFS-CvGCPNC9.js\":\"fd81672eab10febc\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Du5TD5IP.js\":\"a16e6616c6bb1d03\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-LmRf2Vo-.js\":\"12373610dc7af199\",\"/knowledge-medium/chunks/Preview-Dh_B0PTY.js\":\"e332b66825f497aa\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BCUU-6Pa.js\":\"db015ae344bb411d\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BNQKCFsF.js\":\"2d76761a1a6b9c54\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-CjZ-Opvj.js\":\"62758a5e525aff80\",\"/knowledge-medium/chunks/freezeExtensionImports-Dt8BVVo3.js\":\"88dc893f719c7d3f\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BwQQj_fV.js\":\"fdb79a9d5c271dfc\",\"/knowledge-medium/chunks/react-CNRAvIfX.js\":\"d458b348dc6f2ba9\",\"/knowledge-medium/chunks/react-CU7nMX2V.js\":\"5a27f4c2814dcee2\",\"/knowledge-medium/chunks/react-CXJOiMRX.js\":\"b8059a0c84933c7c\",\"/knowledge-medium/chunks/react-DD34QGJp.js\":\"007059e6e2cbec86\",\"/knowledge-medium/chunks/react-DzYmIViW.js\":\"9f986c26c9616131\",\"/knowledge-medium/chunks/react-ZY2dLuZ_.js\":\"0e6d26713f85d261\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BBNtpmi_.js\":\"ce858d5cc4fcbe82\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BHlMzW5v.js\":\"40c672dbb082282e\",\"/knowledge-medium/chunks/react-dom-server.edge.production-B8smdVeK.js\":\"f734bfc94cd44d55\",\"/knowledge-medium/chunks/react-sTzH-NZc.js\":\"dc9a40d70254646e\",\"/knowledge-medium/chunks/server.browser-DnRNErk6.js\":\"ea5d559679b3b312\",\"/knowledge-medium/chunks/textarea-CaKYXJuD.js\":\"10d40db49e6ecc2e\",\"/knowledge-medium/chunks/ui-P-5xU8VQ.js\":\"adc65d05ce4bf347\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"5f1e5abc930ab661\",\"/knowledge-medium/src/appUpdate.js\":\"a33dab95d06c1b68\",\"/knowledge-medium/src/appVersion.js\":\"e0b81f4f5fffb33f\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"6dea1f60bb1d05d4\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"c5601ac5e9a51537\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"c1a9d48f3472ad73\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"0af002594439b5c2\",\"/knowledge-medium/src/components/BlockComponent.js\":\"cdfa8c7deea965f3\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"a0ff9dcca66a6499\",\"/knowledge-medium/src/components/BlockEditor.js\":\"665de4e3164f4ea7\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"3a496bdc10f6b583\",\"/knowledge-medium/src/components/BlockProperties.js\":\"f1382cbeba52c3a7\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"a3564d86b8af03f2\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"f84a5281e2d326e1\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"a4ffec4f9d199f87\",\"/knowledge-medium/src/components/DividerHandle.js\":\"088d2abe05ec513b\",\"/knowledge-medium/src/components/DraftEditor.js\":\"8c5b94ae12f1e883\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"ad0cb9085b2abd1b\",\"/knowledge-medium/src/components/GutterPill.js\":\"fb8de6ed75a93069\",\"/knowledge-medium/src/components/Header.js\":\"2558bb787da44207\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"c9995909a58b7669\",\"/knowledge-medium/src/components/Login.js\":\"904a58ffce7f2d72\",\"/knowledge-medium/src/components/SourceReview.js\":\"518a693a56fa56df\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"39240c813c68c26e\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"847854713262b98b\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"eb8dc7182e9fe712\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"3cfd76322f7e0204\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"e421f4ad0021b67e\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"ca9f79622c06623a\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"e01e96f47a74b693\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"d2141ed256c0e937\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"b5da10c148ad1f24\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"7362075b8d72dc53\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"b942661d1e0a5ae4\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"eae649bdf1f1e558\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"5cf2dee11e5e7bdd\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"3364d6f02e56f68e\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"fc21a98b6d944da5\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"589b0ba5ca97faa5\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"12af90d5a088a111\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"ae60e3f764c21fdc\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"b4f779fecd84a3c8\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"95f87a962d844d6d\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"80dbdec2663ddb48\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"22118488dcb060fc\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"40dcebd3b3b25fa6\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"2df8d8aae1756b40\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"2e7deed4efc80e16\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"480cdc90f031c828\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"06dbe7074544fe4a\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"72b4b10ec840a2b7\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"8c258b72fe715720\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"d4bcbdd4363c5833\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"38f0981904efd008\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"2a40afc6496ab090\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"8d6721b6cb863434\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"0759b049e0964b84\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"eb7f93eeb940559a\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"979f806711e23b58\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"04a737e51ae92b4e\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"087d354f22d699be\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"cf28ad1123018759\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"1c37ab975b348e18\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"e981c408278e8c82\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"82814eaaf3826eda\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"008b779e88daa113\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"9ee4f6f8d29c9df9\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"10bef61bbc24f612\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"9d60e79bb39dc431\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"e07d7655c8dfa535\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"fe105e15542647b1\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"555e74ab7274ca2e\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"0d696d1a40ee9aa9\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"fdd060bdc825e2bc\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"b9c08ec85f381895\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"f037e398df370178\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"0130a1349daf0738\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"7a1a7e080d43ed92\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"bcd9fea1bd11b9c4\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"ac72aaa97c46b6ee\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"53fb745b8d129903\",\"/knowledge-medium/src/components/ui/button.js\":\"5dbfe53a82203307\",\"/knowledge-medium/src/components/ui/card.js\":\"74be0e13407ea494\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"a67e6efa2b1c8a4d\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"bb8ccbf409a89363\",\"/knowledge-medium/src/components/ui/command.js\":\"ca3adf3a1797eb40\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"57706101247a0183\",\"/knowledge-medium/src/components/ui/dialog.js\":\"c8c6877b94118697\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"45bad9a0b39abf8f\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"25fe11952f6b73c4\",\"/knowledge-medium/src/components/ui/index.js\":\"bba15b9f1a89f2c6\",\"/knowledge-medium/src/components/ui/input.js\":\"69e71652b2e8fc9c\",\"/knowledge-medium/src/components/ui/kbd.js\":\"b95c420c8cd92a11\",\"/knowledge-medium/src/components/ui/label.js\":\"f8ec8f06d2555de4\",\"/knowledge-medium/src/components/ui/textarea.js\":\"5be174847eafc66b\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"93075642e6afb572\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"8c5696557f6f6c8f\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"196383e2fda43081\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"c1728086dac60675\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"7777d4a6071c6d63\",\"/knowledge-medium/src/components/util/error.js\":\"cd1ad50a0b1ba703\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"24129b78b1b2dee8\",\"/knowledge-medium/src/components/util/suspense.js\":\"c55c18bee94a8ad2\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"9eb4853c1f6aa36d\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"87b24d98867598b2\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"fd905b81971fbc69\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"275c8a0612864577\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"a8bb672d3091c613\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"68357ba2240c698d\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"332813fbba90d639\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"86aecd915bba1a79\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"bc4829d0e04b174d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"5355a78ba58fd344\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"6dd779b67980bcf9\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"5f72c4d4915a33d3\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"40fd919b0d580d8f\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"403f7dfa60fd77e0\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"880e6f0edd3e6ac6\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"4da927a3beb2888a\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"95859edd7b8a51b4\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"c81df4abaa798761\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"496590be7d094561\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"6932d90894ab5d14\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"e3737e2dbd62f40f\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"9007d0bb67ec5348\",\"/knowledge-medium/src/context/block.js\":\"b59ef40f3d06f296\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"7510740c67afd3a6\",\"/knowledge-medium/src/context/panelControls.js\":\"6663a3e733655cba\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"e36874f9ab77716d\",\"/knowledge-medium/src/context/repo.js\":\"bff6dc0fd4ffdff8\",\"/knowledge-medium/src/data/aliasClaim.js\":\"dfc8530fbbfcf083\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"2272c09e8c1e98d6\",\"/knowledge-medium/src/data/api/blockData.js\":\"5141cbe46fbadaac\",\"/knowledge-medium/src/data/api/blockType.js\":\"b0f766416cb97757\",\"/knowledge-medium/src/data/api/changeScope.js\":\"0a175bdbad64b0e7\",\"/knowledge-medium/src/data/api/codecs.js\":\"b5eed0b4016a00bf\",\"/knowledge-medium/src/data/api/derivedData.js\":\"b5ed9e92b2792a62\",\"/knowledge-medium/src/data/api/errors.js\":\"38a80f39c979a8e7\",\"/knowledge-medium/src/data/api/events.js\":\"1facc0e968664d68\",\"/knowledge-medium/src/data/api/handle.js\":\"ffd5ddc82f308d83\",\"/knowledge-medium/src/data/api/index.js\":\"380f8b6a2cecbbf6\",\"/knowledge-medium/src/data/api/mutator.js\":\"291dfd574a629f4a\",\"/knowledge-medium/src/data/api/processor.js\":\"8f08fc77d7805531\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"c93a037363359324\",\"/knowledge-medium/src/data/api/query.js\":\"e157c88616b541c0\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"a175b2b6ddebe9ac\",\"/knowledge-medium/src/data/api/schema.js\":\"ffd5ddc82f308d83\",\"/knowledge-medium/src/data/api/tx.js\":\"ffd5ddc82f308d83\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"96e4bf305efe20ff\",\"/knowledge-medium/src/data/api/user.js\":\"b9c16f39b89539d9\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"80dfea8fcf1a3431\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"7e3123ab1d258b9c\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"4982ba55ad077350\",\"/knowledge-medium/src/data/block.js\":\"81b3e4c9980697e6\",\"/knowledge-medium/src/data/blockCache.js\":\"7740d2c6a12937b0\",\"/knowledge-medium/src/data/blockId.js\":\"8b22dae8cb56336c\",\"/knowledge-medium/src/data/blockLiveness.js\":\"3f8844262bef9537\",\"/knowledge-medium/src/data/blockMerge.js\":\"5ebdb064d2b8210c\",\"/knowledge-medium/src/data/blockSchema.js\":\"9a829dc58576272f\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0af2a3a7a1cde8e5\",\"/knowledge-medium/src/data/blockTypes.js\":\"92cd651d43829c48\",\"/knowledge-medium/src/data/childrenView.js\":\"f4fe8ac4b88266e8\",\"/knowledge-medium/src/data/clientContext.js\":\"7477390614f56bb8\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"8a17ff61521a1dc8\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"535be59bfc0bfd64\",\"/knowledge-medium/src/data/derivedIds.js\":\"d7e77e96d449ad09\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"a4160547fffbb9d3\",\"/knowledge-medium/src/data/facetBridge.js\":\"7164916bac23fa76\",\"/knowledge-medium/src/data/facets.js\":\"f8fbae46afd105a0\",\"/knowledge-medium/src/data/globalState.js\":\"7706d913cde834f8\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"bcbb1515e4b27770\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"856d2dafd75736be\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"8a947c1668d56305\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"f010be0b7a4828c1\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"19945fa89482cef4\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"1ed8c2471bfa490d\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"eb90035e3c545c5c\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"ce40f85e0ae069c2\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"79ef8b6b4214c8b8\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"754d12283d670de9\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"7a954e7abe111c9e\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"bdbb8906c9a9df35\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"d29012067f8e6a23\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"3003c041498ac4ae\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"083876f620c58623\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"4fd8b76d5d7b930d\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"90a9314e8dee008f\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"1ce9a730b8a5b2a0\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"4cd28e842cb2c596\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"38a5727817d6d985\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"c8c15a7eb3fc0987\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"35103b398b2edc6e\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"888c7c0ba9d6fbf6\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"dc8fba47a35993bb\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"407eb306570d0966\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"85c362fcb88412bb\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3bde82193c499ccb\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"42f3e052d6fc7aab\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"1943a2709411ed13\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"7f495b79a68362e8\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"65e06ecabb3d929a\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"8cf91070b4b2d5a1\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"4c7f727dc44fc1c0\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"fec279682ec0810b\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"4067de3c59230a25\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"84e5a1dd899826ee\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"17b28160a8e42f29\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"ede4b744cd3dcacc\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"dc8569bbe46f78e0\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"ecd6d1d0757c1c42\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"248389e0bc39fa33\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"3a9fa14ef4d2640f\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"6669b28444ba7ef8\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"4d0c006ea99cad64\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"5512803b393cfe57\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"d88c990e29e2636f\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"5b9f8833405a70f9\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"86efbff5581fd37c\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"579ee34bc888f411\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"c04ca61ac578fcf1\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"b5c6999ed2ca0efc\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"30a81f360c37bb2f\",\"/knowledge-medium/src/data/invalidation.js\":\"5408ba77c7481b20\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"d03afd3bfe6093e4\",\"/knowledge-medium/src/data/kernelPage.js\":\"a3ebeb53e25c109c\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"685e5dd09ab853ef\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"082dc2c4464ce8a4\",\"/knowledge-medium/src/data/localDbStorage.js\":\"180bf7af3aa42d00\",\"/knowledge-medium/src/data/localDbVfs.js\":\"13c8cb73bf5cb803\",\"/knowledge-medium/src/data/localSchema.js\":\"29a39b5291945396\",\"/knowledge-medium/src/data/maintenance.js\":\"c49221d2286a863c\",\"/knowledge-medium/src/data/mergeProperties.js\":\"be6efdcaf2dce225\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"294d9dded73cb6cc\",\"/knowledge-medium/src/data/migrationsPage.js\":\"765a7dd7cad1c627\",\"/knowledge-medium/src/data/mutators.js\":\"a22646e95325d92c\",\"/knowledge-medium/src/data/openEditorState.js\":\"8bd256336f99e376\",\"/knowledge-medium/src/data/orderKey.js\":\"9554c08269c54d4f\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"0962c2c209d37d06\",\"/knowledge-medium/src/data/outlineSurface.js\":\"bc2eeaa66cbf5abf\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"5f604d56538d238a\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"8f8d191b174a31aa\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"a809bff8a98c43c5\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"4dae03935bdfa842\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"6d0c48367d0914fa\",\"/knowledge-medium/src/data/properties.js\":\"402a9a979e4f5d26\",\"/knowledge-medium/src/data/propertiesPage.js\":\"6f3febfae2e9cf02\",\"/knowledge-medium/src/data/propertyChildren.js\":\"25ad3ca8ffb44ada\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"0255675bd334d190\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"f3441e4f59dd3006\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"49bb4b3d5bef1d25\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"31f0cd630dabca69\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"91a3219fef558a80\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"85a62f5e9589b1e6\",\"/knowledge-medium/src/data/propertySeeds.js\":\"42f8d2db4e693a53\",\"/knowledge-medium/src/data/recentsPage.js\":\"8f44ee4205e5967d\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c98484665b1a6730\",\"/knowledge-medium/src/data/referenceBlock.js\":\"cf54d1b76ba64494\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"4b2e6430cc73e0cb\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"6bb3cf0e9f14f5dc\",\"/knowledge-medium/src/data/repo.js\":\"4a3a4cf9847cc746\",\"/knowledge-medium/src/data/repoProvider.js\":\"dd877033e81e74fa\",\"/knowledge-medium/src/data/rowProperty.js\":\"924d8bb5e053c9e3\",\"/knowledge-medium/src/data/searchFilter.js\":\"55456b237a028e1e\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"39ffa2a52fd34ff7\",\"/knowledge-medium/src/data/stateBlocks.js\":\"9a20680b56091739\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"c0f1096313cc653a\",\"/knowledge-medium/src/data/structuralInsert.js\":\"629c7d296098d354\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"6892e728e8038c8d\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"32cafcd4e34a6137\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"5ce546afe7d872d8\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"6a30d5dc60088b45\",\"/knowledge-medium/src/data/targets.js\":\"dc55430ac040c5cf\",\"/knowledge-medium/src/data/typeColors.js\":\"0914b3969d9b0603\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e8ee804d0e8c8f61\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"e9931efef7b34bf8\",\"/knowledge-medium/src/data/typeExtraction.js\":\"dcf5db79905c2856\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"cc4a26d36df4533e\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"2b75ea8391c0851c\",\"/knowledge-medium/src/data/typeSeeds.js\":\"0c3447c63b791f46\",\"/knowledge-medium/src/data/typeTagger.js\":\"083dae97f30bb5ef\",\"/knowledge-medium/src/data/typedRecords.js\":\"5955d4a042f13199\",\"/knowledge-medium/src/data/typesPage.js\":\"26ba29af0799b362\",\"/knowledge-medium/src/data/userPrefs.js\":\"9227d77346586525\",\"/knowledge-medium/src/data/userSchemasService.js\":\"5a4005fad8401a5a\",\"/knowledge-medium/src/data/userTypesService.js\":\"d047e04929a74b9a\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"ac0011d4763b6342\",\"/knowledge-medium/src/data/visibleChildren.js\":\"b7c77d2a0d2aea65\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"1d9baacfdf019e7b\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"5c079e70c11d16dc\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"c12cc7a279ffc962\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"ab7e20a0220ded4d\",\"/knowledge-medium/src/data/workspaces.js\":\"b9a213144caa9cfe\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"749883af41d49819\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"ef63a06571fdca78\",\"/knowledge-medium/src/editor/atTrigger.js\":\"1a385c1cb5a54fd9\",\"/knowledge-medium/src/editor/autocomplete.js\":\"29ec65ece9ba0522\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"cec0e4b31ff34c4e\",\"/knowledge-medium/src/editor/contentFlush.js\":\"0e0b1b3eac4788c4\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"3df6ea8271b2731d\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"66c0123d3477b5e6\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"dcf13c031a9d4d9e\",\"/knowledge-medium/src/editor/insertImage.js\":\"319174cf2c33d7d2\",\"/knowledge-medium/src/editor/openReference.js\":\"0f9007cb62d1e6a7\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"d98054e5a95f382a\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"6cdd48195fa3600b\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"57bf02bbb1b66baa\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"118ae7a597aeff28\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"fa70f12631311f81\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"a4b46495a544936b\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"92b73cb73b3d5cac\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"207bebf0bff7e693\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"07c403dc94fbe3dc\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"c4ae31a16e98221d\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"ff7bcfff7b28fd61\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"f084ea4dbce96bbd\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"fc4e8040c6d0766c\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"a4675e4f0b60f52c\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"bb701585981df442\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"2e67ef505f2d6fe6\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"a1be160ce0de7437\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"23ebfa41bd7cb0af\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"b2111b9ab2653238\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"0d1e793137010be5\",\"/knowledge-medium/src/extensions/core.js\":\"21d2a5cd2e0fb8b8\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"ba9f06127905e708\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"ccc4c94598cc3fcf\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"f067589bc2e3e1ac\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"7f1ea6c96bada59a\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"1abde628fc1d5c2e\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"0ea7227e26787e4b\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"dc6dad765a47693e\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"beaf6f1852b70858\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"8be66a954bf13eb5\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"0c69316d2d439909\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"59bd000232c8566b\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"7434eb1f84d188c0\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"114fa30a07fc6680\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"d8e6e174fe720e81\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"83b179c092eb9449\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"257c30c8aaf568ee\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"e5f6f6cba02375fd\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"aebd4c10ace2e509\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"b0d736571e9fa132\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"f7823e7077f3699e\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"9436df585226757b\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"3bb49fa1c886aa94\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"1e53d4237e5f28eb\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"111317d83c923753\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"847511b170011102\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"faf76cb59e9d618c\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"1364eaae55cf743c\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"5156824b1ec5923b\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"68bb903e63876c0e\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"af531f489ce9f404\",\"/knowledge-medium/src/facets/facet.js\":\"f76baecd8eb71077\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"1f0566848a7fb402\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"d0211d4314ced496\",\"/knowledge-medium/src/facets/togglable.js\":\"0b95f3ff47218a01\",\"/knowledge-medium/src/facets/variantFacet.js\":\"04126304050cf67e\",\"/knowledge-medium/src/facets/verbFacet.js\":\"423c35ed5407dc85\",\"/knowledge-medium/src/hooks/block.js\":\"dea8092c04d9651f\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"b309746721a0bbfc\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"8da17e867d40593a\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"db8bbb86d89ab4dc\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"55a625a95b7941b0\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"7b819d12f8280cfd\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"e743094122571754\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"3768486d8e35fec9\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"9530ad86a5f588eb\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"a75f082b80e15517\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"14f33cb4c8c00f2a\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"672d84a155b8c270\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"e749cfe1a37c7ea9\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"69d4283b5c539d05\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"b68a98cac34a8a74\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"8ad5916ca61a62a7\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"62b061b509896690\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"444e912f9eedfb20\",\"/knowledge-medium/src/lib/utils.js\":\"0a254cc1ab15e29d\",\"/knowledge-medium/src/main.js\":\"4c9c4d1296131a72\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"37759d0221db9302\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"bfebeede825ff6f4\",\"/knowledge-medium/src/markdown/context.js\":\"a03548834ab2e5f8\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"6eab351e25aad5af\",\"/knowledge-medium/src/markdown/extensions.js\":\"c0516fd17b1950f7\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"bd392e759ac9a03d\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"1fac7d2173e6cf49\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"8050e480572e3d57\",\"/knowledge-medium/src/minimal-editor.js\":\"08ba79ff98653a86\",\"/knowledge-medium/src/paste/armedCut.js\":\"6f10db9fc164479d\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"e99feabc932e94a5\",\"/knowledge-medium/src/paste/clipboard.js\":\"5a39762e3f7b478e\",\"/knowledge-medium/src/paste/decision.js\":\"3212afda20d3efe3\",\"/knowledge-medium/src/paste/operations.js\":\"643036d3f4c40565\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"b80107ddef189978\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"e190c005d865201b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a859bddca24aa59c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"5491aa02e823621d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"9e972763a99ce6cd\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"c6caf5326f38041c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"227e6de0d2fcb16a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"46e48d0e3fe7b6ab\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"5aee3a425287bb62\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"7e898c5280b362b0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e5d4615018b2c4f9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"28804a4ec2817921\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"db4b51c81ad1950b\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"a11e25f5ed3dfb45\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"b545d1d58de69715\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"0ca8116188ee669a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"2bf08bc75fcff7e0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"631ec7170f9c88ca\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"f01cfa7fb55e994b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"df4ba7e6b35a5832\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"a540fbd86b5920a9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"fb1d4c8516809c9e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"71ed8bf8f8492345\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"1f259b1ace7884ac\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"57374bb083316ef6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"bf23579df0ca0977\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"acfce6b48d9ca958\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"40526ff66ed89512\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"946106807ca6f21f\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"5c88acda502930f1\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"0c01f8fe3a11b2a3\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"97d64394369f9604\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"c04b1e94d7c63aba\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"cabca3962b388d6d\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"bf66569a87bb9dad\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"fe1ad503a08bc7be\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"c39a3f605d11725e\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"d5ea57abbe47b237\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"9b236064c7e2e416\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"7d4a740dd77272ed\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"dad0311949412aac\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"ddf7612b519e0a95\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"f3a5eb770f2520c6\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"e176cc87a62ed6d3\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"b2ebf15d116cc8e6\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"698e86c04978b72d\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"fc8fd9428450fd10\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"58cc3336108e09d0\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"2274f4ff7f38ea82\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"d28b59f80daf306d\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"643605062560aa06\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"a77b5bf4bf80b6f5\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"670cb97283375ec0\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"c1263ca0d11be210\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"402ed56f124a56c0\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"8869fc8ca33d22dc\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"fe37eda3d23eac9b\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"7c454d703c1ed638\",\"/knowledge-medium/src/plugins/alias/index.js\":\"b793087dedb61415\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"b8ffaff97a92972e\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"1b0d0f92df4e8710\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"5762ae6b25aada49\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"4d662213df32130d\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"417935ce6ce3bef7\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"d0586842368eec39\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"a3e17fa00de76d57\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"8fdfc3cecc816444\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"4a5c59431131ab7b\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"9f688d2892a2fb72\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"a7a1f8fea4c82f54\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"011d60793cf682e7\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"660cdbd86c201fa5\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"fa215699e3c8e309\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"bd0eed6b41884137\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"9058a12af493a7e2\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"0963de2919773c81\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"b7c70e1bc23b3879\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"2108e206e5f7f8bb\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"e452a5d83e8675df\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"805e7a601079718e\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"4da50fc0500f932a\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"7e89944d86be6621\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"854fe332c311b856\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"9014c622345081df\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"889a0b13f5841b02\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"54d1f1499f6e07de\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"b817a27c686cdb49\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"c912b73342b90722\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"94f010577ec79181\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"ed69dd7bbb301b3a\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"84ad0211c6d41c0c\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"df233626b941723b\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"5c826b50ec8d3cb5\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"6816bce0770cb7b6\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"0752767a9c897585\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"2ece32daf4edfc21\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"c82b8ebab8835989\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"c2f30d26a4ac0be0\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"9446752cb55fc1e2\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"7a403fbe675def34\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"3c4aea7abe69f859\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"c976fc87ca04451c\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"48ab223eae054572\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"76827c6e0875808b\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"be5725981137974f\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"b902e3a5e6ba5d48\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"156fa37b3074885f\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"8e278da646107652\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"28c40a7c0f1e81f3\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"89de425b3274d1e0\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"510757bb6a7d79bd\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"4d57d5d5359988ce\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"82e753dd42a545ef\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"9cb3967285c59de9\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"26f097c9ea4759a6\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"81aa177ed61df37c\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"f4ab567c6c94a83b\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"4dbf614f098e3837\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"8912bb8d81c26c2a\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"f45a7e2a5fff9fa7\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"7d30500ff18664a9\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"1238919219a664ac\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"6337800363347c50\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"697eb89a4b71a315\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"4418efe76aad8b73\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"167f43bbdcd7ea37\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"47cafb4d09190058\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"f87aa4c6948dd352\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"6ad2a0f68281c2fb\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"b7c808efac196be9\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"6487df2a311616af\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"0ad8a6c1517f252b\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"4c4684e235dfc12b\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"6d673fd886b44373\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"e6ebe870a169e495\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"bc609b87dc87f8f4\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"1de19e1c4f1937b7\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"940be96212682663\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"d2e6f7f61f6002d0\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"4e8b4d209a7408a9\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"5d84f672d8e903f9\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"5f5fc1c1db38a2fc\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"fbeeab462d0b801a\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"3a880f6c1700649b\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"6fbf4c786de00edd\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"dac438c9fc51e1b5\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"ef444f967a335ecf\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"8ee007b68049b863\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"5830dff0627bfe59\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"316963e46abf7a47\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"50d8ada75e64bc25\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"4d12ef78c3de4e44\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"f971b104e744af6e\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"7b59d3765e67bd6b\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"cd623e7bc228801b\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"30b498c7e1b0bba4\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"30499a7c86bade28\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"11507fbd89bbd39b\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"c1924e812444e814\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"d2d3d3918edcf2d1\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"639e65f1cff2950f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"3caa586e3ee8389d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"c3f0654758f59cdb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"d0fe1ae2ccb673e9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"7f38180f463c49c0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"ee8610e689d6af42\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"685253bec89bbb1e\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"452156b429482d57\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"a8a70d9338f1477b\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"92fbc481876b7381\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"d96d05818ebb41b5\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"9c9003316db3986a\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"31f786714b7f9cc6\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"d835ca52c61742e5\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"d9c0b6070309d43b\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"4ed799cc4e7ff0d5\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"2273280b7dd6873d\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"3a0ed5edc5822b44\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"8644a01a88f75963\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"b2475201bc3ef7cd\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"d590cd7d6246a17f\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"2eb508db82bae63e\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"06a5128a68134163\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"7dadbb4ae52c7082\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"ddae64b7b393fe6d\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"8d428b06867b111b\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"39d082b4a797b068\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"5e375ca83d489985\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"9dce82b563d098cd\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3e5d70633b14c686\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"0e33e0468369c05a\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"5f0c2007ac8d7d77\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"888538ad928ddd8e\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"127dbbcba958f2b5\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"8940bba82f318a3b\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"812cf2d55d7875a8\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"30e74a69e360d05d\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"a240b12a0265eb9e\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e1c304ba24d68df0\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"408ca38f4cbcb449\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"c9a24c2a4351e95f\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"7d2ba2978a6455f0\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"754feae164813a5a\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"65aa6c35457240e4\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"857ac0a1d1710b35\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"2be156517b0fe60e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"91322b41fdd88903\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"703dbe51617afd63\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"2ef2b49fa5fbef11\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"37a2b341323d68b4\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"8dac9423a25c80ed\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"a58f7095bfe3f9a4\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"510b970890890f49\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"b026eb959a8d8f7e\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"aaa4de837317b6b6\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"4f5b71c73d697480\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"b6d3e4baafe314cc\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"9ad15e68ff3e234f\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"7a4c3988841d572d\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"3c63621e9503f93a\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"5dfda2ceaca2e782\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"011d3acb8b0d44ea\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"7e363e41ffd23268\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"929def6fede507e0\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"b31d929bd35a8d8c\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"d12f8035f640de50\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"d23b344448a1cd48\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"8929775b51e81de5\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"22b114a2d9d0bc2c\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"14dfb547a729d408\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"f34b1d0e1cacac2d\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"38f179181d3fdf1d\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"ae201fcd464b8002\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"412e5f025994575a\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"c322d23e3a02435a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"dc9030479228cade\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"d7a50a00b9f204b3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"ca3959648e1074b3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0cfdfa8c2a296eb0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a94f95839c0584b9\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"143fddf2f6838e62\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"8bd3f86dc9dc721b\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"796b333ecf805699\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"b53f953802b77437\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"cf25f1095ee7d2be\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"6df219b708075c41\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"083b59f446c71acd\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"e123343570b1fcd2\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"e43a57bf15aca396\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"e034f61708fb73c8\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"b0536504711eba46\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"cd7c4224e6790867\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"bcf3bb3b7749791f\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"7a918fdea781ac32\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"b7a458c171cb931e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"8b9988aebba5bf0a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"b035b005ac20b969\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"6e1732437ac5d4e3\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"dd138482b8ff7827\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"896acbd7e4885e37\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a914eece921f333f\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"6e6a552e9ea2d80f\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"583b91049b2b4ded\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"59f22192dabbbc88\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"73469b0876f985be\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"31f086cb22baafbf\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"552ba8c66d8e2175\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"25e049dc2d4824bc\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"095a577802c6920a\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"65bf3f1f3d8a8835\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"c273bb960b72b1f3\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"88992ac923a8a0ea\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"1b4cd4e2695295d3\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"46c48ea3c91ed2d1\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"3bd59d58ed14a3bd\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"84f53cccc8decab5\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"d73f733277dc60f7\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"21c4a17b77336862\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"4f3d86d5a9ccd8a7\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"4c0549bec3235ef6\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"e59c739685c01f3c\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"ad7d0d4f0111a5a6\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"e1009cf85b1707e5\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"c33e7b04d32cf468\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"eea038991c9e8a82\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"08d840a67ca44173\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"ad3948717814ac29\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"39b7ff5f155503e7\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"4e0737515e131efd\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"2a5294a352607a12\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"0300aa43772d51f6\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"42db1d3a2ff7138a\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"945844e2fde73403\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"b5012f1ca85f81db\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"402441a0fd30acb9\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"523e23c0c34f8448\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"007e424d01efa237\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"36d50a6e68a23533\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"3da815fc42579f6f\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"4bc418cdd9b45f68\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"b94f57a38b61c3d2\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"9e216656c88bfdcc\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"2744846ce7b4824b\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"1e2312bf70139e6d\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"083db4ce25a3205b\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"1ee3ad7d32681ab2\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"1c51f697e918727f\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"635796ba4281ba59\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6e4326f7d6e6776b\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"19beceea9a4d4497\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"a33bbf44d661307c\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"e8d735470e59cba3\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"8c201867986c385f\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"16520c49df368e0c\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"a0b0433d0c22a006\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"29fd20e66856a38f\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"f21ac88db54a7aab\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"72b1fc2ff34facf9\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"deb3f1db5f9eeb24\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"61a85a6e9c52e61b\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"5256fa5d61cbf56f\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"615d61b5a5e7a01f\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"bd5d85372b63b463\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"8530b37363dc452b\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"601afe806cc4b5f0\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"a60efbf540f8619d\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"42d3c8e394e2923a\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"c25d5d03bcc97158\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"dcee9eecd3edc35e\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"6b393c2187cb9ca8\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"e176fda44081247f\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"c9dab9957eb4608f\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"c40045d1260bbbfe\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"ed5dbf0d41fa6905\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"adfcbda4d6855354\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"71d0de536be35042\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"dc7e92f9421ab76b\",\"/knowledge-medium/src/plugins/geo/index.js\":\"2e511803812bc267\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"37388d7e62a2ae36\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"b75824a7fce61816\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"2919b603547ecde4\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"117a7439961de7e5\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"930a78bf0041ff0a\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"90da000ca6ba43c4\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"70bae4765181290f\",\"/knowledge-medium/src/plugins/geo/query.js\":\"7fbdb8edba34f98a\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"bb9605c2e777e482\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"1544fbef9fc13da0\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"81b981204c3288ad\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"7c3f5b046be452cd\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"16e024a800b65875\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"528f8e14b9f77543\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"7bf889276e6dc0e9\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"dc87451574429eab\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"615348523fea9f68\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"54d49faa37e776a1\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"8514a8bc2e174964\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"6a5a700fd1ce5273\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"751f3b851f2ce6ea\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"6a4065075e2722fd\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"071f48b3b5553466\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"e7495401910caed2\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"313459d0ddd464bf\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"6b70700837438715\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"7101e1531a75d990\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"f114f54e71075f0b\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"7309fda9b98d8e05\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"ce54bb35a7878bbf\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"ec15fe42ce74e828\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"f322d363f7180326\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"653918f621b3299e\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"f6c44007a4e8f85d\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"1f6216a7ab20fb8b\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"ec17f0f2083496c0\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"c4fd3596bb7674a6\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"593e928600de73c1\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"b18d71f27faf8f7c\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"01ffa52d32cdaf8e\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"b69a18dec0838b63\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"24a1146b191981e1\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"d9cd7f448c92179e\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"8eb50bbf568f890e\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"dc1e9015e61b0218\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"3475aa408106202e\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"3045c9d6d1fb9e1e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"809b3568c4cad0e3\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"8ef69ab5540825fb\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"b12c23c94b9e0854\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"bb9105b4fcc44ad6\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"a095438d5b3e6e23\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"6815c86553183e6a\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"7ebe7c96253c6769\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"8f350a27b7682a0a\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"1f878ebfa1409577\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"93bad0354ecd4021\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"ce98b51f6d3817f2\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"ca837f025a0f21a0\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"48a2fe792774f893\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"8cd1535b05a052b5\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"4c3b3f834d387fee\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"8544be71b6c3165b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"e305b0ef100a3d13\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"8d58b3bbcd1753bc\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"d2d8262893282bf2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"eaec1e68fff5b18f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"fdde0924eaf0fe8c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b4f97db4475a6098\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"add1af381571917d\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"12b023780508dab1\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"bb2c75ca6faab0c3\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"a5807bb01e542ffa\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"e1dffd366bcaaef7\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"608d652635247d44\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"8ad3974b9a4764e8\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"50bca0c11586b272\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"90de99de8196377a\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"20c58f5544961b16\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"3a97e80ef4bc071d\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"a9d820e1b3690cf3\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"90d2eeba5f941923\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"4dad0f53c105b4f5\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"9d62a0920b1a6080\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"d2af6ca7f69947c4\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"d8a6927d609dd2eb\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"9b6855a3a8634e01\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"3dc01e9cd5e967d6\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"b38ff6ca50b2cae0\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"911bcee613cba269\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"e2240e99cac5aa77\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"77a226e977eab7e1\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"f1ad6eafd17aab1f\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"3485565794e2cb0b\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"f96c93802e2b92c1\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"de0c269dd9af0cd9\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"a684d36e6543ccc8\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"75e884bfe280e85c\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"1d09268aa44dae9f\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"dc1bdb1cab292705\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"6574b1c6f521c8e4\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"b1c402a2e5f63b15\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"c3e9635d3a032d73\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"52bdb8e1236addd1\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"2f5c2892e4e8e2fb\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"a44090662a100f43\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"b7ad4995130690df\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"780df67deab153a6\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"60420287c573e5d6\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"18b56a8626c4a525\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"764aa44e9793d7ce\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"84f874084df75fd7\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"13b759298c1e87b8\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"d6e42ca400b9799f\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"8089c0733c357278\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"e18a4484a5494a8c\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"d32a331054226a71\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"57364a2c4391011f\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"ce7f65e422aa0cc5\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"0917e5d09ffe7b95\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"d63ab7e9e0825d38\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"d24110adb2c10023\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"a6abb022fba22f02\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"987ed4badbd1495e\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"9d29b3618238a65e\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"675c2a3fa038c6a3\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"89a90fb4a9715172\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"9ff2f10c52c3ed07\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"19d67cbec705cbe0\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"ed205628bd56d750\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"b6dc51aa4af5f6ff\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"9705329a93a90ef6\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"65dd98f60c0d76b9\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"7c60515dc21ced68\",\"/knowledge-medium/src/plugins/recents/index.js\":\"3cf453b326650188\",\"/knowledge-medium/src/plugins/recents/target.js\":\"dfe6521f4a33ff93\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"9a4d459e2f16bde8\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"d098194771ed19d1\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"2a41f051161b6bdb\",\"/knowledge-medium/src/plugins/references/index.js\":\"5998f5e2031524dc\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c443d7c012be2a11\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"3216c0ef8747fdc4\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"8f3018a66987c1c8\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"6d366a20d8fc9726\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"b7569468eb2a8e5f\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"d522c68e5af44447\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"abf677c266b2c840\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"0be64c3e7ce4f6d5\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"5ade27a3cee0c09d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"68377cacb342ab67\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"78f3ffd67a031cef\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"d29fc786db158556\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"778ca29118cc94c0\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"ffefac596f2362da\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"f8b401ba34b5eee4\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"82bb34c5b18ae577\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"723e2c2587cb55e4\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"7c693c446c1fc22a\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"f8bc85f667053587\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"402bb235cb9169b3\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"983d26dfd4526db2\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ca46932de248b79b\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"cf2178de36cb2947\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"5e44c2e33f87259b\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"c077b01fcbcdcb20\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"1fd4d9b20093aa2e\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"4754cfb021480210\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"b024209a4b4b7c6c\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"89e54b9a6278db6e\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"d6635a7b23f73ec5\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"727a723db7f7b8ff\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"f822f293d4fb1718\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"a86172b3465c543f\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"0bcdfa27e0aef487\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"765bab7b5fb90c29\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"8402cf56d2a93f2a\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"d2073fa11031ec65\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"65637f3abc21c896\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"a401a521fc7130c4\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"1d3266c860960435\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"1ca3ca831803b1d7\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"dfcbecc15eccf381\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"60042e915224c49c\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"cbdd93c003e5a049\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"22f4b5447a4bf508\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"5826a9fd1d6ac5ba\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"952aa8c53785e171\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"a430f21920f2abf9\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"3a43dc42764866b9\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"9e04536f0fed7291\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"b2fb4b3bc35b3777\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"c00c9aa10c81da20\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"1348f6e6eae19ba6\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"5acde20988f9b088\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"a8c96904b26a0339\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"078a6d65b263fd2d\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"e6c741a5e59d55d0\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"56cb2304ed069858\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"2f8ab491adf2003d\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"2e721c6cdf8f2d36\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"bbc5b542e2b5ad97\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"7c8b0793aaa7342a\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"0313f077bea65ed2\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"2b703f4f2184142d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"850029f8b300aa25\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"2b1137ca1423cad5\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"a0a6fbc9ad7857b8\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"7c2e48539ed82732\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"ff087be9bdf6d202\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"0a57cf2893e82e94\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"9659d108dd245ac1\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"bfb755ddf23ee671\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"56312671cd7b1860\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d5cdbcbc203c9b82\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"b109c9199b1c3c28\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"20f86e2dc3e6a7d7\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"63e7ac54ca3ba6b7\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"44fadc169c63c09f\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"3bf18ddc414e032e\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"0f77517cd09ba772\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"467238c18015d805\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"bafa1dae819baf72\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"0590a327b0311ed0\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"a03e73901b0799fb\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"792f74b71c9f2d30\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"6b20b31cb5e34dfe\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"b1b0cabe768e2bd6\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"84a400d922468f88\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"e7e81b6333b81c43\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"115b78f6be05d371\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"fdcf666ba53264ad\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"7119374b02b12282\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"ae99ab7bd029e72d\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"64ee80fac7b0e871\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"9caec908cee73910\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"1de5de0ff791dba5\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a16f6da45ce4f8d9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"3393ca763b909b68\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"d3515c5608838cfb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"07e6d828785b74a8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"668590153ac503df\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"5f5806b7e0cec84c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"d5309cbb18ab31ea\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"fe5b5d66336c2fa2\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"781f3010f79ec93a\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"db529283b3ce6c1d\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"4a87fee6174c7fc8\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"b9d514fb50e5571c\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"986666c43145cae3\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"ea34c44b124f59b1\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"671cf59a56f8aed5\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"a1d20ec5647499a7\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"f9ae474e97051cea\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"c323903b53a1969c\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"ad15681ed627e1f4\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"f26c9749b57b9876\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"74e4dc5d72a41310\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"de856ae23658d083\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"9208e8ca1fd036e9\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"adc5cbf730d595d2\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"c36bedbe62296e6f\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"8bb0e38154b73c2f\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"c037f5c902040345\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"4637707f9c888df6\",\"/knowledge-medium/src/plugins/tables/index.js\":\"20110d64c11e60d1\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"5819306081865014\",\"/knowledge-medium/src/plugins/tables/model.js\":\"42fc887055d9cf9a\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"2d986a1f4fcf6ca0\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"6e8267d435937cdc\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"c21431fa3e306d5e\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"0182536bee0b2dcd\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"176b2adc9479a852\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"6f8618af64afa5d5\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"64b54a35f8ae58a6\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"73e580b383ca4c14\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"3b055c524f20669d\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"2ed83596361f840b\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"65d9b548f7c65f9b\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"77f35ae57f4bf5d5\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"28d251f36d3035d2\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"42ce85ba3b3f48ae\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"ead7950dd2a5775e\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"c70de222e620eb79\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"2cb4f8cc6b4f4720\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"4dcc6ec490fa6664\",\"/knowledge-medium/src/plugins/todo/index.js\":\"c9d993d02295aa79\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"f7e1c774eac5883d\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"aef0baf437d860fd\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"763d4b05ee978f55\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"3c56f8214d8f8f25\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"ac9ecf9af664b2c0\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"3846d72b854ea9ae\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"0ecd9ff98af1dad6\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"422640e45bafab38\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"dce29f8466276b39\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"da212349b81aa74f\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"8f49e4b71ef64e4b\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"dcc50d219f6fd808\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"bd2ed5d233460af0\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"c255c4165b7bb1f7\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"afa637518c182b9b\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"236f7f989eaedcb4\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"56628fa70442d6b3\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"fc072daf1671e95b\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"d829da9ee13aad33\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"0c379d7daf03b856\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"3b1e3aa6c0b9cc02\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"fe79f97e76c99411\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"4b2188267c621760\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"ae611c08027dedde\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"5faf863c30d0aadb\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"1434931547345ec3\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"f35dd70b4e4163fb\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"660fc904fc29a3e8\",\"/knowledge-medium/src/registerServiceWorker.js\":\"b42b0f2f717f09df\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"4561fa5572710ffb\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"3f1480f4e78bab77\",\"/knowledge-medium/src/services/authStorage.js\":\"407067448c6af796\",\"/knowledge-medium/src/services/powersync.js\":\"7faf17d2088b1d0f\",\"/knowledge-medium/src/services/supabase.js\":\"cdaf565c93cdaf0d\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"aac95753096522aa\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"94e3fd9890f99d51\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"2be7eff6660fc4e5\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"54d0ff2e4d88d2ee\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"59faf5abb79870d2\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"408f222f7ad5c4e6\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"34ae61ee43c0b39c\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"f7d1529907591ca4\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"eacfa235493fef5f\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"854de1adaabef861\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"543dae91efc76a62\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"821f24c1c7795532\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"30e38d0307d53465\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"a3ba7f1d2417e04b\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"6b03ff0b88d3dfca\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"240131a04d34f414\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"adee3aae19b23c2b\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"3cac1804032d92e8\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"2518d088bca03706\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"f22959471735bddf\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"fdb121f5497c8460\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"ce6206fb0dd42494\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"60c9529f43b5a5c3\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"b3d2e5fa5b126e12\",\"/knowledge-medium/src/shortcuts/types.js\":\"31048652800b1761\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"07250e5ba72055d0\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"30be3cecd7d50113\",\"/knowledge-medium/src/shortcuts/utils.js\":\"2010d85f9322e00d\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"0274c0d65b1216b0\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"bab91480da926cdc\",\"/knowledge-medium/src/sync/byteTransform.js\":\"af0b67e37a57595d\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"9816e1fe132c2b62\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"0ee9d22fca93565e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"14a930f20261c841\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"018ab6bab714a31b\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"f7e39574e6235c10\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"2e74128079e20443\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"eac46088eb32beff\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"4602584c4c5c288c\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"4d1e192482f7c8ea\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"1d2dfa5ee066418d\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"fed39735b7d94e68\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"aefc89b2c84fe05b\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"13e28c33307c5a64\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"785d6d2211fa8c34\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"c3247c7d5d63d77d\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"dae869a16e5a1523\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"5481190c0c0c7acb\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"2aeda20e4bf9a1e7\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"8f416adf6663c645\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"4c05d5e0c8383f41\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"a7a268d5a8c21064\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"81bca0e4d2a25187\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"43a1e3ff215f4c84\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"40d1ebf687f6c5f4\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"bff0403651027d36\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"e108745e3f5b93f7\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"3ad5c1cac525e45b\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"56a91ac800fc3a96\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"362bb9d476975dc3\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"79dd26e8b788e08a\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"859ad8418d4b460f\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"4b20c2bb8dfb388c\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"f2aa0369db4b808e\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"e832d9b0509cfeda\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"2ef4d6e11cdaed0e\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"2de7e126067fa3be\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"2b7c74044d4ea7cb\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"b46985659d90eb46\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"3648e59d938ceaaa\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e91e3214d92804ff\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"c665f9c70d853ce6\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"74f30bf9645fdb70\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"73b75453b96e8299\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"dd49593adcd93ee0\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"36e5eb428a06a41e\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"7ca5ab7fcd5ee2a6\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"4788b6e5a4310c0f\",\"/knowledge-medium/src/sync/transform.js\":\"57e70bd86b52580d\",\"/knowledge-medium/src/themeBootDefaults.js\":\"c1efd707249d4abd\",\"/knowledge-medium/src/types.js\":\"72a9f112a2324446\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"a6b1998a6d65d01c\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"9066eadee1d4a0f6\",\"/knowledge-medium/src/utils/array.js\":\"045bcbe90571bbf2\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"5739db30a6390119\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"8618aaa39239327a\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"b42f847700d1bd95\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"fac60a80449f0d41\",\"/knowledge-medium/src/utils/callbackSet.js\":\"23e44432e47f638e\",\"/knowledge-medium/src/utils/clientId.js\":\"eb77a17716b42058\",\"/knowledge-medium/src/utils/codemirror.js\":\"e09c067e1902370c\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"6ae3982bb92d86ee\",\"/knowledge-medium/src/utils/copy.js\":\"ae8e1c0097e653ea\",\"/knowledge-medium/src/utils/crc32.js\":\"f3406c4cb62cf9ac\",\"/knowledge-medium/src/utils/dailyPage.js\":\"a3aadd1a407edcc0\",\"/knowledge-medium/src/utils/dbForensics.js\":\"06b2636d671f0719\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"c5a45f17c10f8375\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"f89ecc50063a5d06\",\"/knowledge-medium/src/utils/dialogs.js\":\"af25581dc92687bb\",\"/knowledge-medium/src/utils/dom.js\":\"b002bf8a44ca1abe\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"767bacdddda713b5\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"0f496d0158e882e8\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"85f1cb3dd24ee59a\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"a02bb32bae8442f5\",\"/knowledge-medium/src/utils/flipSlide.js\":\"240fa6c2e6cb3f87\",\"/knowledge-medium/src/utils/fnv1a.js\":\"57004f1d47df072b\",\"/knowledge-medium/src/utils/formatBytes.js\":\"83a06c81b0730f2a\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"db4829f3d835cdad\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"60eebb5e2bf87eb4\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"a4bca8c78f0c93ce\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"2d8e830003524d0b\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"985ce8037215c3f1\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"fb63247fe9c2c132\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"d9a103ad4979b7a9\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"db6bf19c79e06572\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"0ebbbdd560cdc8ae\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"654bacbe929dd5b8\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"ccfd4a0b91c588ca\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"95295f1750f3fe63\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"9aab4b632e894c31\",\"/knowledge-medium/src/utils/markdownParser.js\":\"7f0bda1bcf410574\",\"/knowledge-medium/src/utils/memoize.js\":\"3645c1f0c1a12801\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"d3ee149fb6801aa6\",\"/knowledge-medium/src/utils/nameList.js\":\"9ba7a414fd4f4591\",\"/knowledge-medium/src/utils/navigation.js\":\"66bd464f25a25d67\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"99cec84f9b84e639\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"277930c2414ccd77\",\"/knowledge-medium/src/utils/panelClearance.js\":\"f884e5452043d0de\",\"/knowledge-medium/src/utils/panelHistory.js\":\"6dcb51c5f2bb7d8a\",\"/knowledge-medium/src/utils/panelLanes.js\":\"4101e8e79417e901\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"1dafec4fdc545413\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"d244bbce0906d7f0\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"2a0e77d6d4442b6e\",\"/knowledge-medium/src/utils/platform.js\":\"6b59c65e0c23bdaa\",\"/knowledge-medium/src/utils/pluralize.js\":\"df10af00ae4bbbb1\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"ad7829a7c5298740\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"f57090e0a39bd213\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"84ad3e0077ad65fb\",\"/knowledge-medium/src/utils/react.js\":\"dcb316bbdb9f76af\",\"/knowledge-medium/src/utils/relativeDate.js\":\"f54ae5a29a563ec7\",\"/knowledge-medium/src/utils/relativeTime.js\":\"a253c0aebb012625\",\"/knowledge-medium/src/utils/renderScope.js\":\"c6e50781fb51d9cd\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"74d2ab08c32e849d\",\"/knowledge-medium/src/utils/routing.js\":\"65ce8052db15448d\",\"/knowledge-medium/src/utils/safeMode.js\":\"df0b738eac92c933\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"f24072e4cd35be8d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"a595a2b8cc5c739e\",\"/knowledge-medium/src/utils/selection.js\":\"c076b6d6fd943f13\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"93ced69d794c16f5\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"7cab056c6c8b80e7\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"352894f0165979ed\",\"/knowledge-medium/src/utils/state.js\":\"7d4c3d94859c8e99\",\"/knowledge-medium/src/utils/string.js\":\"840cb6d7557c62c9\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"2c30794d0283f9b9\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"42020949c5025435\",\"/knowledge-medium/src/utils/toast.js\":\"1e33bbe4430c4b71\",\"/knowledge-medium/src/utils/toggleStore.js\":\"2b054cb40d6c74d0\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"171a73e817b81b4b\",\"/knowledge-medium/src/utils/userActivity.js\":\"6e34ed3a0c444ff4\",\"/knowledge-medium/src/utils/viewTransition.js\":\"05e12be134a4d178\",\"/knowledge-medium/src/utils/viewport.js\":\"898a05019dc46778\",\"/knowledge-medium/src/utils/webLock.js\":\"811a92c46fe4e898\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"44934dcc2ea1531f\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"9d09554189a71755\",\"/knowledge-medium/src/utils/zipArchive.js\":\"bbbe6c3ddfb2990c\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"c3ac0143d6e81985\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"aa11573c51d0b760\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"8bef318fcddfb766\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"10311009aa825c46\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"0a1ac8c0ee074a50\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"700e2ae7edc53c6e\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"8c4f79b6d49d908a\",\"/knowledge-medium/src/vendor/react-dom.js\":\"3f1a3950446086d6\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"9cf4c9574f7785b3\",\"/knowledge-medium/src/vendor/react.js\":\"8c5330a74fa22ff9\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

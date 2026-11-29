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
		buildId: "a54a15b31ef6-2f76647d",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"1933457c5fece298\",\"/knowledge-medium/index.html\":\"1933457c5fece298\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-DLOcWWwL.js\":\"850f219ddf073864\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CCl0iEyf.js\":\"ecd1e7572ee8d153\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-Be4CRYBm.js\":\"a633cf7f9b8d8a9a\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-FAfYH73i.js\":\"324fd1561032e314\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-DsiK9Kh6.js\":\"9dd8437bac4017ab\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"33a9786d706db7d2\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-yWk54ani.js\":\"9ab0e61c1c5c42e4\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-Con1Z1Ef.js\":\"096bef330ba5142a\",\"/knowledge-medium/assets/MemoryVFS-B3TIXXid.js\":\"074188e1e97c44a2\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Cfa_RVjq.js\":\"31dbc6a4a31707e5\",\"/knowledge-medium/chunks/FacadeVFS-DyVyamUo.js\":\"a07424ca511ecb09\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-l7VNeNv7.js\":\"2ecfb6c2589b41f7\",\"/knowledge-medium/chunks/MemoryVFS-_fPRkUyi.js\":\"60955d5d8aea440d\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CWw4pOsY.js\":\"37112dddb58c3ce9\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-FHU7Wxf1.js\":\"e4d226550986a038\",\"/knowledge-medium/chunks/Preview-BQh9KMY7.js\":\"c100a53096ac3c58\",\"/knowledge-medium/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/chunks/card-KUFQ5_DX.js\":\"80302d22a616e03e\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-CyzthhYB.js\":\"5f0eb85c5b9095c6\",\"/knowledge-medium/chunks/freezeExtensionImports-D7qs-14t.js\":\"d8a85cdfe68c7dd1\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-3L0gs2vo.js\":\"ae0b51c29cc0127a\",\"/knowledge-medium/chunks/react-BKfKGZCJ.js\":\"2ecdeee6cb9ecd6a\",\"/knowledge-medium/chunks/react-BpGiyTA2.js\":\"1949b4c20bc9e0ba\",\"/knowledge-medium/chunks/react-C4pQrVCA.js\":\"2722add1921d94f1\",\"/knowledge-medium/chunks/react-CjT8F4Mg.js\":\"29df8e88c4fb572c\",\"/knowledge-medium/chunks/react-CjvP7yMS.js\":\"18aa9b674e9eed86\",\"/knowledge-medium/chunks/react-DjP4Qwm3.js\":\"57e35b3b6e8afd51\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-B1e007-8.js\":\"1ec78b7bda2a69d0\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BzMPkZzQ.js\":\"fff59943739535e6\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Cx7v2jnW.js\":\"656a82266db18ebc\",\"/knowledge-medium/chunks/react-vuatlcro.js\":\"7aa84be64a20649a\",\"/knowledge-medium/chunks/server.browser-DdqKhe0q.js\":\"69240221a178d6b0\",\"/knowledge-medium/chunks/textarea-BIiEmztZ.js\":\"ca1fba021f0c1c46\",\"/knowledge-medium/chunks/ui-CkWAr7dg.js\":\"29169ec54df018f8\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"0cdf48cdc94acc30\",\"/knowledge-medium/src/appUpdate.js\":\"5899e9c197ddd9d5\",\"/knowledge-medium/src/appVersion.js\":\"6ecafc45e2b56765\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"3f79e7de530a0d34\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"8480095397de3acf\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"a2e509ad38571414\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"0554eb28425b5de1\",\"/knowledge-medium/src/components/BlockComponent.js\":\"f616086cccd5e025\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"4ca650031c051e66\",\"/knowledge-medium/src/components/BlockEditor.js\":\"8a8b60400754f1fb\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"00508af2b9cf8963\",\"/knowledge-medium/src/components/BlockProperties.js\":\"ebe9e15ede27cc7e\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"3aee54c6fb88baf3\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"6f636477d04b99bd\",\"/knowledge-medium/src/components/DividerHandle.js\":\"7fb3bf46a4f082e9\",\"/knowledge-medium/src/components/DraftEditor.js\":\"3a54b3291166a66e\",\"/knowledge-medium/src/components/GutterPill.js\":\"89b0308b06737843\",\"/knowledge-medium/src/components/Header.js\":\"962638b8dd017058\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"89e704cc4435e5d8\",\"/knowledge-medium/src/components/Login.js\":\"ea67a55a7e56e227\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"36cc9b0ed7032ed3\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"eb173002843dd74e\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"33b31b15bf0bbf42\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"959937b63115ce7d\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"6428e30413b57277\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"d5d2559d33aa091d\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"e3a94349e80a3f9b\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"ea4f8b6f175f083a\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"595f49954ddc876f\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"924bec60f3578868\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"233cabfa827832f3\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"472f939e9af65f93\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"e905bda1facd3a28\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"495bf13b32a53fa2\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"5bbf6bc978a406d0\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"8ba9840b300f02ac\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"2fcf07f94e258d80\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"432b80a8b84a2c13\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"5b5caac8f4cd5de2\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"c9c616bb03032146\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"d159f45acc23ac7d\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"4b0df45029769f92\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"99a363a3cd046f30\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"a71d9ff270bd17b0\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"9aada365eb9da517\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"2c0e9abdd508e561\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"afe35b0d184b2986\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"86b4c3013f3010c2\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"d450cb6109f8e2b1\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"323a473836f11f3c\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"300071935d45f142\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"99aa05012d2956dd\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"99efd7732b19f5a0\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"cc79a94fd8605aab\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"165c9b9fc5c8e309\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"53b6aa28f659be25\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"719573fb854cff6a\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"e4bb6a2319d88d13\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"9fa30a719659abd4\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"acdf1258e523f0bd\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"7440d8f0f31043a1\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"0c359b3901c2f3f7\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"5c51ad4fe83b5bac\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"0d91428543b77219\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"9ebfa2f7cc7900ee\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"e1a955e560c95823\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"50cbfd8c25417d0f\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"28b82b3bf015cc82\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"40222bf63d4c2adc\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"81189c2cad932a89\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"74a8e2fd55eec205\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"118adfffdc9fc962\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"b404bb26e7d64cc4\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"d4c09b3959380553\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"dd1b8a521111fc3a\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"c7d3b297a5edf6be\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"731426fcfb9db874\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"ca822a55a98310dc\",\"/knowledge-medium/src/components/ui/button.js\":\"103490bce68feee4\",\"/knowledge-medium/src/components/ui/card.js\":\"78762d109a0dc68e\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"bed45c06f16cb45e\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"ad2ffe0d590a41a4\",\"/knowledge-medium/src/components/ui/command.js\":\"1ed25050be8230b3\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"4e13491eab3f40f0\",\"/knowledge-medium/src/components/ui/dialog.js\":\"5786144d2d4a2b3f\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"aa26d7237898e82b\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"798d4618b72f8e32\",\"/knowledge-medium/src/components/ui/index.js\":\"1e2a14999ac1a980\",\"/knowledge-medium/src/components/ui/input.js\":\"bcd0442412b7524c\",\"/knowledge-medium/src/components/ui/kbd.js\":\"0d0751d520d3c249\",\"/knowledge-medium/src/components/ui/label.js\":\"00323c582c79a8f8\",\"/knowledge-medium/src/components/ui/textarea.js\":\"05b634a8a1c1e960\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"075998752a98491d\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"1f2fc94605bee87a\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"a6c97467a645b2b5\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"23b380306f6b799d\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"75360400c70052fb\",\"/knowledge-medium/src/components/util/error.js\":\"2192fed2fd9572db\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"fde778f370593827\",\"/knowledge-medium/src/components/util/suspense.js\":\"bf6009ee5b60b947\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"448f862aff9a69d0\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"e920777348e15c6c\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"c95a12e6ced1dbca\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"5100292170f4db05\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"63efbfe01039a6c4\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"169f480350dab985\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"5dc563dbd4cfd9d3\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"382a1ea00f981d8e\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"3b62074b60ed8e96\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"43846c4decac1c9a\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"76b6188cf12c865d\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"f1dc6e60a1622eb6\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"de027a5cd088aa9f\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"faad35423a72e9ab\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"dadcfd4c5aadf7d1\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"f69ebcf9b9b78d69\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"a9569b1499bdb95b\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"b665efd36de31cde\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"d09efaa41f39f78d\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"2729215dc3af9bd5\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"b53df39051602c92\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"b95c0c61235576dc\",\"/knowledge-medium/src/context/block.js\":\"443878d372f5426a\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"e86c323a9326711e\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"9252dc22cbccc10f\",\"/knowledge-medium/src/context/repo.js\":\"7eecae4edadffaf3\",\"/knowledge-medium/src/data/aliasClaim.js\":\"0effc50dbc788a93\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"2bb6cbafadd41616\",\"/knowledge-medium/src/data/api/blockData.js\":\"dbf7c79636a818d0\",\"/knowledge-medium/src/data/api/blockType.js\":\"f41a982add3e5126\",\"/knowledge-medium/src/data/api/changeScope.js\":\"c8958bcade7569f3\",\"/knowledge-medium/src/data/api/codecs.js\":\"e9f786a883e6b135\",\"/knowledge-medium/src/data/api/derivedData.js\":\"cb682cd4e084bb28\",\"/knowledge-medium/src/data/api/errors.js\":\"e54e127ff2e27983\",\"/knowledge-medium/src/data/api/events.js\":\"a79632490b4df3d5\",\"/knowledge-medium/src/data/api/handle.js\":\"4b6f918a7308d2cc\",\"/knowledge-medium/src/data/api/index.js\":\"e7800cfb5142d71e\",\"/knowledge-medium/src/data/api/mutator.js\":\"dfe654c81ca1204c\",\"/knowledge-medium/src/data/api/processor.js\":\"f9846fef040ae558\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"2db5dc7f4c3011fa\",\"/knowledge-medium/src/data/api/query.js\":\"d3f4421502047957\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"93c3a19f26c3aa22\",\"/knowledge-medium/src/data/api/schema.js\":\"4b6f918a7308d2cc\",\"/knowledge-medium/src/data/api/tx.js\":\"4b6f918a7308d2cc\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"7eee1737effc704a\",\"/knowledge-medium/src/data/api/user.js\":\"7b33ef98197f0abf\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"973963d699fd05b4\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"80fd201aad2043dd\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"dbd64f54283ac9b6\",\"/knowledge-medium/src/data/block.js\":\"37cabeb5a63f9cd0\",\"/knowledge-medium/src/data/blockCache.js\":\"f165048fcc9ec6c2\",\"/knowledge-medium/src/data/blockId.js\":\"e6e47df9bf408bf3\",\"/knowledge-medium/src/data/blockLiveness.js\":\"bc5823d4fdb33aa3\",\"/knowledge-medium/src/data/blockMerge.js\":\"d396f9a349007282\",\"/knowledge-medium/src/data/blockSchema.js\":\"f4848804c18742c7\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"dea2f104bf5d4499\",\"/knowledge-medium/src/data/blockTypes.js\":\"b5b05b7cb5cbe879\",\"/knowledge-medium/src/data/childrenView.js\":\"f08dce1e3f18e41a\",\"/knowledge-medium/src/data/clientContext.js\":\"ccbb0665833ccc04\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"5fb8b1c1f6b64a27\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"49f27754ef2e2602\",\"/knowledge-medium/src/data/derivedIds.js\":\"ba3741b570c24a63\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"d01f2b96fcadc79e\",\"/knowledge-medium/src/data/facetBridge.js\":\"5e106a2ffaccb995\",\"/knowledge-medium/src/data/facets.js\":\"cb092a6e7c8edd53\",\"/knowledge-medium/src/data/globalState.js\":\"134fdd7dcc1c07ce\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"dd8e545f2165e286\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"0aeb655ac636d296\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"fc4f4aa8d2d9db67\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"2ec12ac7e0236ccd\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"f3026017e61bb5fa\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"928ed3618baae459\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"54cb430e148ea5b3\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"39cf3a9ec2985ce9\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"af64ff0497b5a225\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"50674c4f818b1f66\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"972b3dc20db33a41\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"08ff5a1b82b482ad\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"7883971b71728512\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"285904cca49f0964\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"e036d9f22c86e6f4\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"7bcf8c11adf8f2f0\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"362f3caa768e339f\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"685ad2a29b4bba1b\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"b68db0d524a31826\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"366b9530e6a96c8c\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"22d5da70ed88a747\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"e08290bf505840c1\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"b43aac6ecbd86784\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"05831e296e1ca2e4\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"7b9a4668286e37ff\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"28b466c3c22acf61\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"351e56178ae37032\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"ebfe5bb3a0cd9209\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"7e5d225bc68778f4\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"2691a52faa7a6dfb\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"bbb9b7187364f98b\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"c1831d8a47adb695\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"09a2107e15cc0739\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"fd9df9c23efb8831\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"9badc3c7361eba23\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"b98645df4dbec8bf\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"7fb37e149db63f3b\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"59a908aa1f5a49db\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"32539d6f113cf51f\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"18880fd952c7c9c4\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"661c845d4251aaa0\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"d82cebadbf31a8a5\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"2aae5cf6ebb9feff\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"45a32f27e2210900\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"bb883e6456ba5c03\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"912cd0fa05275720\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"d1839bc6ff2cd290\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"7ab9a1682a998994\",\"/knowledge-medium/src/data/invalidation.js\":\"bfd000e79fca4e41\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"37bb56b3179753b5\",\"/knowledge-medium/src/data/kernelPage.js\":\"e1679a5cc1c4bbf8\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"15d35ebfda6a7a6c\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"828dcb7e381641c7\",\"/knowledge-medium/src/data/localDbStorage.js\":\"aef0a4dff3b0b931\",\"/knowledge-medium/src/data/localDbVfs.js\":\"0795a6357be3d63f\",\"/knowledge-medium/src/data/localSchema.js\":\"6d254117912b0d50\",\"/knowledge-medium/src/data/maintenance.js\":\"f63f473708744ba9\",\"/knowledge-medium/src/data/mergeProperties.js\":\"33827be27cb98b6e\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"17489dde66731298\",\"/knowledge-medium/src/data/migrationsPage.js\":\"2de088a37c41ec6d\",\"/knowledge-medium/src/data/mutators.js\":\"8d957137b88b4eee\",\"/knowledge-medium/src/data/orderKey.js\":\"f9fb2aa3d782a51c\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"13d4b2ffe2b1fb4e\",\"/knowledge-medium/src/data/outlineSurface.js\":\"01ebdcfed4016d11\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"f17e810c11e2117c\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"368a62fd9347a87b\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"2f20c9beb082aabf\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"ac63c3015ab033d2\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"e574df162ecf40d4\",\"/knowledge-medium/src/data/properties.js\":\"1397ab9fe87d4403\",\"/knowledge-medium/src/data/propertiesPage.js\":\"7b883c7e01c55c60\",\"/knowledge-medium/src/data/propertyChildren.js\":\"633ba98e0209a4bb\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"dbdc89b95d4bbf4d\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"34562c5fe6979ade\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"c7e6f24c95adcafe\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"ae92cc976e1966f7\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"95db78f5836fb46b\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"72eba537466c25c7\",\"/knowledge-medium/src/data/propertySeeds.js\":\"3600cccbff84c327\",\"/knowledge-medium/src/data/recentsPage.js\":\"db3b71790a777940\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"4a4894dca429f6bd\",\"/knowledge-medium/src/data/referenceBlock.js\":\"29b028177fd13236\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"fa792316068823e1\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"ab4b7c44a85b8600\",\"/knowledge-medium/src/data/repo.js\":\"5e67291fb91bc1ed\",\"/knowledge-medium/src/data/repoProvider.js\":\"63d42d89ecd5f7e8\",\"/knowledge-medium/src/data/rowProperty.js\":\"a220d4c6593b593a\",\"/knowledge-medium/src/data/searchFilter.js\":\"1b663f3b365ed1bc\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"fe637be2325c53f2\",\"/knowledge-medium/src/data/stateBlocks.js\":\"68929f9b610cd36b\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"6e90605e588a4685\",\"/knowledge-medium/src/data/structuralInsert.js\":\"60729d32dac090e2\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"463a60408b802332\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"076de3eab2f2e2b0\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"5ce86ae4a078a571\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"b78ef810070996a2\",\"/knowledge-medium/src/data/targets.js\":\"21ccdf8eff0bc86c\",\"/knowledge-medium/src/data/typeColors.js\":\"b2a724556008fb15\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"01f8e618c8fcc663\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"b161f1b66acead88\",\"/knowledge-medium/src/data/typeExtraction.js\":\"e0a3601c18770d3d\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"3cf40811454887e9\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"aec61e08d1547d90\",\"/knowledge-medium/src/data/typeSeeds.js\":\"4c605b6b3b5c750f\",\"/knowledge-medium/src/data/typeTagger.js\":\"b219e15315751eec\",\"/knowledge-medium/src/data/typedRecords.js\":\"8216c0338ec2aeed\",\"/knowledge-medium/src/data/typesPage.js\":\"9930da5f5c9208e0\",\"/knowledge-medium/src/data/userPrefs.js\":\"de1396a8405a6684\",\"/knowledge-medium/src/data/userSchemasService.js\":\"a81cfe0d3f561e03\",\"/knowledge-medium/src/data/userTypesService.js\":\"e016a450fd6fbcd9\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"b508faef5ef2bf81\",\"/knowledge-medium/src/data/visibleChildren.js\":\"3d9f765eac97eb84\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"ddc74b9056b79a78\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"ffea21abdbda3d4e\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"649ac57c66ec5b56\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"9466351c3667df30\",\"/knowledge-medium/src/data/workspaces.js\":\"fe82efb594cf7f2d\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"517bf1d24ae3102c\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"27493f1c35604755\",\"/knowledge-medium/src/editor/atTrigger.js\":\"2314b03080d02585\",\"/knowledge-medium/src/editor/autocomplete.js\":\"b04c945c8817fa31\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"3f97c5a52b711f53\",\"/knowledge-medium/src/editor/contentFlush.js\":\"90104da04e5758e9\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"5ccbbdf72beaaaa6\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"aaef5471468b8137\",\"/knowledge-medium/src/editor/insertImage.js\":\"581defe891c2da89\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"7768746916120069\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"e47dae6f59a1f4e2\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"c2530fd2994bd5b8\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"9ed7e56b87acc0d0\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"3ea6c808094aced4\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"737495b0bf5e4b9c\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"cee70afb0e3bc0ce\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"18b7ebe8396a15c4\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"44d206f4b035ea43\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"692e002326b94981\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"fbb3ef011b9c766f\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"2d6b96997bac8dd3\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"8ad1a6c50fa8e0b2\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"8c5510ec18929a9c\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"206fd74efe74c793\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"99f3eccaa71e8bee\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"ead8e517bb17fe23\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"b02a185aeab67e4b\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"db6b8d971406b506\",\"/knowledge-medium/src/extensions/core.js\":\"58fbb2973f4ade1a\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"de84fb5f0bfffa2b\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"00091378526df62d\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"e4f29992f09f1f41\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"03c308385c577d8d\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"6413a123e26b2240\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"f1416805807ed1f5\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"edf415320e84cb34\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"504cd907b4361e9c\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"554a5cc3bf31570e\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"4d89166289f8ba77\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"e63aee6a303e8176\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"c3134646e472f135\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"b60716dd8b71ba61\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"4919681ce74bcfbd\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"0c8f5be91ff5f88e\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"827234f3063b46e7\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"272924a9ac044638\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"6fa3a3ef3d834294\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"98e40343892a7b6a\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"c8ff2094fb690e2c\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"0e44c95ec43bdd4d\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"5122bd9ab7e4c8a4\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"4248e4d1cec03492\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"b2a0af18f9dab0b0\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"f695bd5f0095e6e5\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"64c5d50480e4a907\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"28ed3556008cec43\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"296a11763102f050\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"feb20f0adc5f0079\",\"/knowledge-medium/src/facets/facet.js\":\"d372e15faea5263e\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"b18801c143fa0933\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"73edff7fe05f06bd\",\"/knowledge-medium/src/facets/togglable.js\":\"72e3ca930524517d\",\"/knowledge-medium/src/facets/variantFacet.js\":\"1e5f193c53d7171d\",\"/knowledge-medium/src/facets/verbFacet.js\":\"edfd23ee0a394f5a\",\"/knowledge-medium/src/hooks/block.js\":\"f6ea641b19faee50\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"a78f9d1ebb0c9436\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"787fa0e0cf301b78\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"c830c7d39942b2dd\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"4a90d676e757a40d\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"4d2d588aa58f2dd2\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"9d6feb71c546d48d\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"282b8caca55feb47\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"fe94df3de2fbea96\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"42089db1d1e17cc7\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"ba7d75e068cb6d2c\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"d0c5f799eb99d74b\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"72e7254ddecdca97\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"c3bc5eb62bafed34\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"6ecaf0c3e74bd215\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"a32b50a228e7fabc\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"c22853e0caf0c4f1\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"dd0b78434a04c0c1\",\"/knowledge-medium/src/lib/utils.js\":\"7057ac51208db41d\",\"/knowledge-medium/src/main.js\":\"e617363ec7ce32a7\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"e6a4e843e05e38c9\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"1491f7fc49a50090\",\"/knowledge-medium/src/markdown/context.js\":\"60645449f8b0c6eb\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"3e7fb634f860cfdf\",\"/knowledge-medium/src/markdown/extensions.js\":\"dc1fdcaf6a277f72\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"0501191199579a4f\",\"/knowledge-medium/src/minimal-editor.js\":\"dae12caae7243e1b\",\"/knowledge-medium/src/paste/armedCut.js\":\"1865a662db4afede\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"caf28ed5b475135a\",\"/knowledge-medium/src/paste/clipboard.js\":\"af487e1226f482e9\",\"/knowledge-medium/src/paste/decision.js\":\"a2f6b717e1a5ad8a\",\"/knowledge-medium/src/paste/operations.js\":\"aa2f357bbfde2d10\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"1d1afab59641bef0\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"0ed99d28b0fab7b0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"799099af55973777\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"4c3be0b7d7376f19\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"aba85bdf188e98a0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f4702cc9fdbdca4b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"630cbd94f90ee025\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"faae0ad242d9d1e2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"5af52789ce1dda46\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"1f943b80af369fec\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"b341769b7f291a4a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"48494ee8be5b564c\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"a769f02e869d711d\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5ba8b48486b0b87c\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"36af7bcf4c639ceb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"0508282482b7974b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"cba08c8a98c43500\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"3242db1b8094c805\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"9a95ddbefbe0356a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"5f89b445e576c24b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"fb7959fa73650620\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"1c695bc67719d09f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"a78770aa59d70acd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"0a7b7afd987b646e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"b07f9cf1f60e0050\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"3fb10b9d401e4211\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"4f311657236befd6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"4262fb5299d882d7\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"73cce3e43ab01470\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"532b1beaaf4d91bf\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"4d8e35a0a9a52333\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"67bbf4db8d9bd596\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"25aaf82c290b1f1f\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"35d4880186254636\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"fde32c99706b913d\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"9179f366ebda75d5\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"5f083e095749155a\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"0ad55d6397441138\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"20517bce96cf33ad\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"1097b90189b969ac\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"709718f3504e48ef\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"9ff55d78ed821c97\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"8c7ab11bf86a8459\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"f3be13cabbc085ec\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"a15cd641d1f0f359\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"8031dff86f92fadc\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"e5f8af3a16cd1f41\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"f962fe5bb6215d0c\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"cf955586bbc1e26d\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"b820a0f8221dde61\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"e0aefee5ff3b7c4c\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"b0f0e7e5c18eab67\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"fba35c58050f4902\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"72e646760b8d20db\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"5d5a6fc8ed02576a\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"0516c0768278e117\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"f07f80aef9a55a54\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"a9e93937895a4705\",\"/knowledge-medium/src/plugins/alias/index.js\":\"d730029d2b7b49fc\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"19e60b970f7c06eb\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"ad623f8fb2c3591c\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"fd4052b0d90842d0\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"3f105a923e913eab\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"ad210b10f4d1e08b\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"05c32a2958185147\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"913d72c2c57e954d\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"952f45c63e27722b\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"e3ae394b5a56d7e1\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"42876ce28c68c361\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"443a5802b07861d3\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"2da9b068606da571\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"5be3ab303edf0f42\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"913a22029481ae35\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"bc14c9ae6d16355f\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"5407adfe7b07814c\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"e0dd318a0341c8c8\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"143bb44247c9ebe8\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"e3bca2eaa0a07849\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"751758ced13137d2\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"33603c3a28ab2fad\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"b6f02dd26be1abdc\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"c8ec66b81f735494\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"c2d2c8bda4d7238b\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"bcf1b59a4fd2e0e9\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"78fc9ec2314deb6e\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"9d81c658d85836df\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"f2adde9fd8729ade\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"dd9726c9f4320f0a\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"49c047adbcbb7ecf\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"722b5e4b30ff2cd8\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"c07d4b7f612aa368\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"72351a11aa86496e\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"134157eb1141aa10\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"efe47340eb97a452\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"bf57cfa06c09b1af\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"9543c374f5246def\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"7b012e267f14c0d1\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"e7714bf8745fc5e2\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"8b4f6eb0ce9c06bd\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"e0a1995284b222b7\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"2f6a7ec5eb23e7e1\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"243cb04dacd94541\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"c70ceef1d4b5d642\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"b56753778aec3501\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"a1316d25349f6776\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"182d187e31afb44b\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"bc96e14a1ad96261\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"192c69e4493c980d\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"da4c5032250a5891\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"cbe12ed1775904a1\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"248ab802278c5290\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"cfb5052c8964f28b\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"cca2d1cf2cfbe139\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"b05f7cb65ead5e53\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"8806da5389055c0f\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"3c21458c2da30e18\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"7d0ecf1c91f3a1f3\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"718bfa5f79c830cb\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"56704d6ad82b3050\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"cfb49858f370e391\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"11415b253247a16e\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"58c18547cf5eb850\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"8353f65b0226b9c9\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"54c3f5e649ab8f8d\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"4d3673ef1df77104\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"5776d89f56e19a2f\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"1ba5faa7f27887aa\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"9a1e0d5cd10c1fcb\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"eab89df7dde0e726\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"0048cf65b4ab7cb8\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"a734b689fe0b9020\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"1ea025cd601eb1bb\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"827a0f8a2d831460\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"64e0f128b01f9daa\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"3b011088c2121f70\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"fd4a6cc7f32a5220\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"0ebca55f709ffa2e\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"cdb082b88bdc7acf\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"310237e99c7c9efd\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"79291c3bb2e99b60\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"dbc0c9a2a16255c2\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"7cbb87eb537e67f7\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"adb67d2e22f461bf\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"b6e5c4d3a45f1059\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"40c73ca5ed6d5ac6\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"ba2f51183f550357\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"ef9132cb61925277\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"8b5fd3a11f21697e\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"fb106381e9fb0f9e\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"4b8413dbd851a346\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"a53878b686380eb2\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"416e55d322bbc2b4\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"819bd30a04d7e8c0\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"24951bf03c21c138\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"554fcd4208f6f387\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"cb6a75424cb5e4b2\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"7f7a41c45f1f5ea8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"91c566d7f53b841f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"ba72281cc4424d54\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"536b4114fbe7e158\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"547b0bbab16d8fcb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"26658764399607f0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"047808db424d4e59\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"0ceb414a87f45a3f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"2832645e9b646d56\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"8bda45cb02e4cf88\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"f432675604fe3cd8\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"c3e486927deee1b1\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"4587d89aa9ae845d\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"3ff8e00c8f154994\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"d8df3593cf15e00f\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"c5cfdbd04e02fd66\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"35c2f0b24fbea769\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"2144d7119c0f8cb9\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"9f9f8f61996be51a\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"4ad540eb29799201\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"f2a43102659f0c65\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"f6ffed44f24e8b5d\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"2656276b9cd8aaba\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"fb9b55263052bee1\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"e88590444f9a9322\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"79fe7671b04db6a6\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"d9b7cc71c49adfc5\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"348590768149e4b1\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"288c7b10c1624593\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"60ca9d8b98dd2247\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"1057c73a24d7bb13\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"6cd07a8b013dd6e8\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"a7ba3a8a0576d377\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"0716368094d72f10\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"f62c39faaed49610\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"29ed9029c3531266\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"09ee0131564e19fc\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"9b49953ff2d0bc76\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"e3a9581236783a63\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"bddf368fc94726fc\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"82ba73f61a5b5d10\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"7c5e89dcf0d4c951\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"460a2f1e03f452db\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"d9cd4bfaa34c6c9c\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"eb3593a481165371\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"7065efe203727f38\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"f6cb63ce9ec01c64\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"9eb77e4c85bea5c6\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"6e89542b10c77a41\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"c2e967db731d8c62\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"ed14eadffabe01f2\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"1c378a3491be52b1\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"00bf2b30673667ad\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"b5f446b65bbbb2f5\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"0482dee8b6c0be82\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"993f94c6a1ba23cb\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"16968dd3e6a25f99\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"79ff7011481d14c3\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"80582763542e3160\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"103114d6d93498d2\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"e5021f5547443108\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"156c6d1b6b251666\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"2285422b78c844e7\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"822e9d341272280d\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"30cc23db328b3ff6\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"ae09e597dba6a198\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"b22b1b05f1136d2b\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"7117374a92bfa814\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"71896e55230022e1\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"be326beffb3820bd\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"a26c7c1d76d7749d\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"9b80b6ee09015b75\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"7f8ab671397ec6dd\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"009e996d761b8c50\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"afedb0dd25282fe0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"236bb6d368d3f554\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"56c00f531b3de9dc\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"9ca5c15d2704cff6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"6d14fb183b15740a\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"11bd5dbfdcdd80e9\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"e60cae3a3dd00807\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"44a1204f08b45fef\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"c3309a0e9b14c5b4\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"d7270fd867b51ab5\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"71f65ddfc30fa88c\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"50cec8587750a426\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"9cf0f0aa69cc1157\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"c208b1223f0212a6\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"8d76171ee101ae46\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"8266e35173e24808\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"ef1e986cfb6b29cb\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"187f2f15f1f89a5d\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"ee9e0f6076d5c910\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"9f5151344d699ae4\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"6352c687cd2d8a03\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"332f501a672a4dcd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"37245469c92f15f5\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"67c212e154da6a1f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"d424c4d244eac293\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"6baf29b0f12ba0ae\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"27916deee7ac45d4\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"f4e3896e5991031b\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"dca25cc65dfc13dc\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"47c8930adc5fc1ae\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"c6ae65a697e6f478\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"9e769547e3e7777c\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"0f7ac0f85d46df3c\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"a1f4f2778b1d8878\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"220b2501a1a71ea7\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"b804621d55243f88\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"189587d8be8e7e42\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"e6534c5f1d1da5a0\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"4f7bea830cd5861f\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"5f91a99b860236c2\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ba70560c3b2d8e0f\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"5d1cc3639f86bd3d\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"20d8f50cf66b69e6\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"a094e8ed8e1b3f7a\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"9cf177885ae3d1fb\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"b7ded1038bd66847\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3803670dce1c4e84\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"07e91b9cdcbbf316\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"d808411bf5dd6f10\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"11bf64143d2cad08\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"3ac2932334275590\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"8d23b690def71519\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"46c0de3d42bd72a3\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"6617d75d1a90312e\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"edb05083f7f719d8\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"c5f6c5476b37f806\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"88977e1790e03d2e\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"3a9396955f6a9d74\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"b085ddd53c5cd7c1\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"2088c20053dde73c\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"455494ffa508c3fe\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"d651ea8bfa500742\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"50bc63c77273e921\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"7b7727efe0c4b5c4\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"4cfc0c80ee11c8e5\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"163694d9a1c49fcc\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"f9747c8e2873d377\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"04c3f8c062c0880c\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"06a7649332276d72\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"1318086bb41434bf\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"e7f3a606e6548015\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"71bf35a2d0387e98\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"645e39920e85513a\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"e06b49949f326be9\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"11f540e7028a1165\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"16a4bdc831230b94\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"e05abc56d8d3128a\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"75fe1d8b29eb4526\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"302903284655670e\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"4ba1a0a2e4369fd4\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"2e26d73ee1c214c2\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"2ba62a2d8abcc1aa\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"e4d13914d086a6d3\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"e130df0030c1e05d\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"ea57e7f0649356fb\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"7da8eab7208aa804\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"83a9bef4d8b39a35\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"fdfcbe928d9f0da6\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"697784c0c37753dd\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"680a2939a102f406\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"e863415218dfbf0e\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"93d3300e6120e7c2\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"b076fcb071c5730b\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"dbb63051b31a0e0e\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"e37495b6a9d3df8a\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"701dc0d9162bd758\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"dce29eac0c583444\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"eb5413b28b3dd6b3\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"e47d979374a4ee83\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"424487bea7d48001\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"960a8ec911616c55\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"29d0a91bc2f22c10\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"4faced3b756ba854\",\"/knowledge-medium/src/plugins/geo/index.js\":\"ef14d8a18b51e642\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"0921e0aad99e4e85\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"e8bd8c2486fe700d\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"14835fd3e8ad387b\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"a187f24dba413b63\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"198a12652e88b3af\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"b18c0737978e3aa9\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"0b8e45873d5714b5\",\"/knowledge-medium/src/plugins/geo/query.js\":\"0cf316a43d9bbd2b\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"43f528511fc65964\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"38c3fbc4542f7e04\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"2e433387da2ae00b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"ec75dca1f171702a\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"ef300ac91ca5153f\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"0ee7a667df98ea44\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"a230df2a8d128a9d\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"e55ffef8030822d5\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"c06f20aa8463f578\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"194f1f63c09e529b\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"666fb5ac15f238d5\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"79eaf51b34ada932\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"d84598103e6a87f8\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"a00296caa6a7dd05\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"2ad55198fd09e3ef\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"e4cdd6c7031a9e72\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"01083f0934d8630b\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"fbcfb5945258582e\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"85736415c4a6844f\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"6ef7666eb5f0a3d5\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"a24ac39b35b8ca01\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"53055cd68d9acb3f\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"234eb837c46e5390\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"3527875b208c94f0\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"8924d7f29059d21a\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"f0502d89c54ca2b9\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"dd8a40044c9e015f\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"ac87095fbc1d222b\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"7505cf9b7e96a820\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"e51be382b2b67a8c\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"6f3bcdb37977d327\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"d93998f6ec16ac8b\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"89127d5bddad78b4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"32a6b6763755bd04\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"1679f6a3b96d223b\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"c1d19b25c692bfa7\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"e8eb7217ed6bf64d\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"22944894f204fc07\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"3e709c5791f11283\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"a584482f3c64d9fe\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"5ff2bb1f67cfaf0f\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"b5b6badb88d03a8e\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"96d9efeb7c3d14da\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"b70237257c91fbed\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"098cc98b32a1d976\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"b5dcbe6203eab5bf\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"3df74ebba6137d85\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"92457c01939a8f31\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"b284dd35b0a98248\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"018deb380a72a13d\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"ef49599bc4c2249e\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"92e238e12554bbdd\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"478865a51b018834\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"fb5745f751b3c26c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"c5d164a6919a8e44\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"55cf9d9fe610b3c6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"6fef95d313907d59\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"582515f2f5954c71\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"dceea7fe61622ca0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"46846d53c11d9801\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"25b30bcd0c2e6b13\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a34e6f3420b1ff68\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"8f1bfb8c2b9cefa4\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"7da52abbdc55baa7\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d6f21e7a6f4a5121\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3a5a1be95af44f5d\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"237e9803e7f2384a\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"beae52c7047cbeb7\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"9e83039b078000ed\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"4053dd2f593fedae\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"3d1b000ca536b7d9\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"c5f72855fe6838ef\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"38eb54b4f0439804\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"a5e68396a7915676\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"5e2a1fd61da7c829\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"d68a574d44ce562f\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"cf3255eabbe7daea\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"6dbe2ac91d92ccc2\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"b4594e453b47ff77\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"d7f17e643401087d\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"296822d2508d9e4a\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"3f4f9d8d4ad4efae\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"eb165aa1109d305d\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"0f4c1ab94188eb96\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"d0165e67da912e2e\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"03d2c7bdb2db1a08\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"62f1ebc778b675fd\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"18f9c07b555d4d55\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"95f210431ced9607\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"dcc89ccf5a0a2ef1\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"0d6ef8d666ddace6\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"1fbf663d5eedc9f9\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"39e06c157435cc16\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"0e6f6738a37d7eab\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"9cab39ba7e591670\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"815b31ded84f49fc\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"6b233f037d92fd0a\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"1c130740eceeca1f\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"fd6b24e38e279d79\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"4aac4903a5e2d3d5\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"a23ebb2aa74f3a6b\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"3f32e02e6a4840de\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"2cead14356738832\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"d374693294f1c72a\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"8ef54396a4960f44\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"052756bb180c78f8\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"389143ff95af26e9\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"de8a02f3bb440349\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"55c97bf8466598ea\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"97fb4b554610f064\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"48f4ba8ae5bc3fa5\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"c48b2a98c55b1012\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"0bcd83d9964c76ff\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"2a0706e85e45dd32\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"4c2b2489ebdc5fc2\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"6084a51b12f972ea\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"c1f71cc4098428b1\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"afdf2f58e30086c3\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"50103807779df0ed\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"104c448d4fe9539f\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"f45db9c30715697c\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"bdf95131a90b4456\",\"/knowledge-medium/src/plugins/recents/index.js\":\"a4f453ba052a70c1\",\"/knowledge-medium/src/plugins/recents/target.js\":\"421e9a3e61b73238\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"76b097121be0ab97\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"c8df72ded4a09193\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"ae03c444fd31f775\",\"/knowledge-medium/src/plugins/references/index.js\":\"e5ae490b4814651a\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"35b146bf52656e3f\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"93c891b3a77cfc99\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"4f72bdde2e17805b\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"13548e248c89fe18\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"82c30dda3f1a63ce\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"162cbe7c7a4d39f9\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"6216c151ee900f84\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"e78aecee45ba0aeb\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"eaacbca63cd6a2ec\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"cf7d8ea4448eaa68\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"6e344657f8e2eba2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"720605934556aee7\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"c511abdd52a59d34\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"70eb587547a95a9b\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"48834cee0fbb204e\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"d092dae8182aa856\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"68f6cb899c5e7d57\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"ccbc7e8cb3109d07\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"398024842932f17f\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"aa7d176cf32bbb57\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"04706a57e4539f45\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"093652b5fd939736\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"8fd890e0df64d02c\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"dde67e3fc11c03e3\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"8053470355c4f3aa\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"499721bfddca34a7\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"028919e1a87aa964\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"60bd60ea0cd5caec\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"66fa3bb7c6217548\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"8972345c92b3eabd\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"7acad47c29b467bf\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"5460a5dcca6b4a45\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"a856996ce5643d89\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"45393cab1b33d780\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"bbedfa5e9d36a029\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"cb4a3ee719ea74c2\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"5c50bf57e3e01a07\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"19cc77a1e7d21f72\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"f854627fe5fdc5e1\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"4461dee95c9fb1d1\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"4367d5593dfdafda\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"a98cd6c08029faa9\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"dcd8f305c6b05b8d\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"3d817806bf55338f\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"f958afd68ec492a4\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"0e734c1bf9a3fafd\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"1282d8f526263dc9\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"fdda07bd42a2f663\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"7e4d6f6398bcc983\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"85dded9d70088adc\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"3b553ff7008d0601\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"f8cfd9352fcb154f\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"010405af0cafbf17\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"4b38a9268df2c038\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"6af64c8233b225c5\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"0ac93228c5ab7d5c\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"dff15e5043c9da90\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"e0cff7b253067bb5\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"20cd42a7c8107c6e\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"c7c85c8ffe990cfb\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"24752e72c802dd49\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"661ca0780c4637af\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"4846f08497d70148\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"e9930d2b37e8a12c\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"8cf97e356f44418a\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"6475adc75cfb33f6\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"585738659e3c879d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"f4350db50336323b\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"9d5baa22427a94ee\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"7075d049760b9e3f\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"db92bb716b70738a\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"ed9a88fe78d80b87\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"1a4f870d0e9dc639\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"c3f18e8c0ecc48a4\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"786946adf36f03bc\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"04db7eda2aa5a243\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"f932ade84076a235\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"2bcf89d267a9a25d\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"c0eb5e931f87ed4b\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"5ecfc1aee006d27a\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"0cfd15be92e66215\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"781cb72e4a340fd0\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"40369e2ad7d19fe6\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"fe1181f2f1c1e421\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"a47fba767a6cc6dc\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"7a6f3c95f235d202\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"70c6eeb8a1033e4e\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"04dd580b826eb7ce\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"3b3b36fcb236a1cc\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"c4652f7351e1821c\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"b511072b86963818\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"b51b9eb6a4b2a4bf\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"c664b4690af88f59\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"10ad2e9317c4e96c\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"75128d739c0c5c0c\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"9425b07456d9b5c3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"085bb10c0b8f4267\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"aff1b14d9a1d8ad2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"1b57b3927b386a9d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"8a59d6f666aa8e9a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"5d712bc69f6b5ef0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"c94531c3a04ed536\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"56dce730f185276d\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"ffe89eefcc803e35\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"e754f11566f6abd0\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"227840896d69f8b6\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"309588de109c7617\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"fcfad8cbe18fe333\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"13848fc72c528efd\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"8397427e53ab2b3b\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"5b581b6ab614ba57\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"1aa405934224729e\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"c42cf4e89479808a\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"b1d0c8f62c97e339\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"fe1d64d08d1705e4\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"ec0881a51874d3f8\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"675f6de3eadfead7\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"caa6c548efc20632\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"9293173fbed6dda1\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"7a5adc945ace93e7\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"58ecc3a6496d741c\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"6507d30d6daf6a27\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"be8d23c90671a5d0\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"9390177be5f014ec\",\"/knowledge-medium/src/plugins/tables/index.js\":\"5187bb5d424cc22a\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"8af016952ff74b73\",\"/knowledge-medium/src/plugins/tables/model.js\":\"4b0f0d57bfedf18c\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"298b0d5f45019815\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"9fbf9bd8acabb701\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"c3e9bb125e3a523f\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"1bfcf34b51d8a02c\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"9f4532fc80a5f73a\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"d2b82dfbb3885aa8\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"493c6cc9146431c2\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"96b7399f80579544\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"998c5ce84abfdd2e\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"0dfc0b13c83f4c6e\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"6228e423ef1415c8\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"ee53f5a5cc7a9c04\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"44d6ce95edac9754\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"a4dd6dc7c38069ca\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"7f52f3a20b2e7785\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"9ae0947677e60c34\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"ddda5cc150b7c73b\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"9463fde0453e6656\",\"/knowledge-medium/src/plugins/todo/index.js\":\"8f0545a9ceb8e1eb\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"a30696c23e51c8f0\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"a69268a71e160a71\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"3a7caa228bd22c6d\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"49410b9ddc3a9920\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"91c4c6c85f39f3a6\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"f4ad195d7340edac\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"5778c50cbd7ec37c\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"16be48438f341fd5\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"1f75d651487d57d0\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"2fe4ebc1b8d03c91\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"387ebbfcfc09257a\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"78bb60a83b48a27f\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"67ffb940d9cbe01d\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"9008a713db530f98\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"64fcbc5bf41d0801\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"e667e9bef391ff5e\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"02ae9936d38a7e33\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"d7aebddf4079243e\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"9ef78cebf32b82a8\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"6cc7168766cbd0d2\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"aaaf92a31c5ada68\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"9eca50cc3afee3f6\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"4a97fb2b151c1e6d\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"31a506d201ad53a0\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"cca99e5271379985\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"a7d5b29ca93bbf49\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"bbdf6d17cc991400\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"7318d6b022a3f9da\",\"/knowledge-medium/src/registerServiceWorker.js\":\"4ef2ce3ebdf477dc\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"f3fbb406b6c5c8d3\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"09925e753a84b996\",\"/knowledge-medium/src/services/authStorage.js\":\"c06813a649746fcc\",\"/knowledge-medium/src/services/powersync.js\":\"2d272ba392d5bf3f\",\"/knowledge-medium/src/services/supabase.js\":\"985fbc0098e687a9\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"5b52ad88e105570b\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"b54c9c1b5d4173d5\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"d275cd802a08df7c\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"18704f3d95cc274b\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"59f309c62a95be3d\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"9518181c01c93680\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"07bb76653b1edad2\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"e9021e7e94fff657\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"26666b90309105a0\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"a61fe139f8f1a000\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"a8545ca8d4969d85\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"661f69050ca7a071\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"66e4c021037c85f7\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"c688551c5ff0eea8\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"99cc906904b80d34\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"4e44a543a9dc2e7c\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"c1ef6358dc511e88\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"9c91f288f4437edc\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"578242696dbd24e8\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"984178becfb403d7\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"027faf022ff5f913\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"081de309bbc2647b\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"237bf72e701eedad\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"75e5fb08f076cf89\",\"/knowledge-medium/src/shortcuts/types.js\":\"c1d3f446e26fd5ad\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"ae68965b505027c8\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"c2e185d7a85047c0\",\"/knowledge-medium/src/shortcuts/utils.js\":\"fd3cff26c4481d5d\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"0904ac5f584ecce9\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"1b20596d18787f6b\",\"/knowledge-medium/src/sync/byteTransform.js\":\"cca4504b3aac1312\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"980564fcfc80b2d0\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"25709a694e320f6e\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"bbc259a34a377964\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"bb0cbc7b07541fba\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"e32f67417f6f2a40\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"75f4206a62ba6567\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"e0460bd5749f7d35\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"b35c189d152e5bc3\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"0bfa9537b728ed76\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"cd2dfe3dd730c631\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"fdbc56ffa2eceec2\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"b572ccfdc73682ee\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"a1d40a37b745355e\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"e97558881ceed172\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"1fe449d890c5c405\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"8cb449df7693ecd1\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"a307eb9d1501c7bc\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"503d9eba9bae09b8\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"0a5aea291d717dbc\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"0abf7230f5db2201\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"b496410076e1986a\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"ad906c688808c5a0\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"e54d85cb48fc6069\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"2db2e52cea60aa19\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"22029dcc0ca2ca18\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"ef7785d43a77f747\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"aec603153945e131\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"faf70c0071afad79\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"63de24638c64baeb\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"0b838dd48b920222\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"ffa587b2af8db79c\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"21140b4f4dab4852\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"f8ec1e03ba0ff420\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"4e4778de4aef3133\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"6185ee0ae837e654\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"17a6de2a43e8ea94\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"948a1c64ea084a0b\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"450de5b476dc0a63\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"5a7a44485a3e8e2e\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"d715104a71efad0a\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"3cdf28fd91e23532\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"7339906efa25397b\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"e2a61f56794dd7cd\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"71a572a8d78cfd25\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"f77510b697838982\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"1346476ea701cff8\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"64920fe074cb32dc\",\"/knowledge-medium/src/sync/transform.js\":\"7cc4bed87499f87f\",\"/knowledge-medium/src/themeBootDefaults.js\":\"8034417dceb11bcf\",\"/knowledge-medium/src/types.js\":\"be97c479f646cee2\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"5855aaf89fb265ee\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"0c7bfab13e542721\",\"/knowledge-medium/src/utils/array.js\":\"fce444726fa4186f\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"0a06084f27478730\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"135fc7394ef93b37\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"095564fa51c26253\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"06c7de1389f3d0e3\",\"/knowledge-medium/src/utils/callbackSet.js\":\"b299a2215c6a49c9\",\"/knowledge-medium/src/utils/clientId.js\":\"2b5de288d5754a79\",\"/knowledge-medium/src/utils/codemirror.js\":\"2fa226e05642ded6\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e2a5670eb435151c\",\"/knowledge-medium/src/utils/copy.js\":\"a0221246c6c2687c\",\"/knowledge-medium/src/utils/dailyPage.js\":\"13820319948019e3\",\"/knowledge-medium/src/utils/dbForensics.js\":\"ae155ba8713906ea\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"ad15df80638c766a\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"0a17ded264f5cd1e\",\"/knowledge-medium/src/utils/dialogs.js\":\"5673cdb7a58488b4\",\"/knowledge-medium/src/utils/dom.js\":\"4a54f82b49656296\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"fed3a8bca89ca0c4\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"b1a29a742c6c9413\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"903b3b839e37fd93\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"d041c46dab7c7d30\",\"/knowledge-medium/src/utils/flipSlide.js\":\"fac9a793ce6673cc\",\"/knowledge-medium/src/utils/fnv1a.js\":\"22437d5e25785d33\",\"/knowledge-medium/src/utils/formatBytes.js\":\"2a8edcee21c0bcd5\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"c980aaa007b1a164\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"46ff09b3e544feb5\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"b543ee76b749faa7\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"d215fc7e0365a57b\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"63d5b3b9767ecba6\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"48dbbee66b8cd38d\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"e098d8cdcf170daa\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"aff13d4c425402f0\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"2c4eb6f6c8b75921\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"28744993989a1532\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"650a248b6321f0f2\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"3f6e58676a93f04f\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"3423444e73bc5103\",\"/knowledge-medium/src/utils/markdownParser.js\":\"7a29c5896cffa6b8\",\"/knowledge-medium/src/utils/memoize.js\":\"dddd614b023944cb\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"fbd928b022290401\",\"/knowledge-medium/src/utils/nameList.js\":\"703446f216f4876c\",\"/knowledge-medium/src/utils/navigation.js\":\"cfedc3bc4f4d8b01\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"7c596229432522ec\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"777803651eed3b0e\",\"/knowledge-medium/src/utils/panelClearance.js\":\"3ec60b50d1174522\",\"/knowledge-medium/src/utils/panelHistory.js\":\"c418171c0cdb7be9\",\"/knowledge-medium/src/utils/panelLanes.js\":\"3dfda3c25af5056e\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"b743a3d4fc82e35d\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"729c9f78228fe26f\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"bbe1ed555136bbbe\",\"/knowledge-medium/src/utils/platform.js\":\"e3355113aab375db\",\"/knowledge-medium/src/utils/pluralize.js\":\"0772197d645fb562\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"d4f6d672caaeec86\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"523c478eb505246c\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"35a2d93f1d3da300\",\"/knowledge-medium/src/utils/react.js\":\"3d7a6785b01962eb\",\"/knowledge-medium/src/utils/relativeDate.js\":\"c3cfd9004fae4bc8\",\"/knowledge-medium/src/utils/relativeTime.js\":\"11a76ab1d482c748\",\"/knowledge-medium/src/utils/renderScope.js\":\"18bff64500094d60\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"86a10f549f29a022\",\"/knowledge-medium/src/utils/routing.js\":\"2d1dfbe38798f566\",\"/knowledge-medium/src/utils/safeMode.js\":\"8a5117ccb9698285\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"d4fde9977826248d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"c0ce263ac656fe90\",\"/knowledge-medium/src/utils/selection.js\":\"9d72dbb6b0ebd9f8\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"07f5b36844cb2e06\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"56dfef995c5b0993\",\"/knowledge-medium/src/utils/state.js\":\"2ea10f4fda3cbe4c\",\"/knowledge-medium/src/utils/string.js\":\"afa86cbbe5c2dc48\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"34242252beaf40df\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"bb15ceded2e547a5\",\"/knowledge-medium/src/utils/toast.js\":\"ae0d78aaa2c16ac1\",\"/knowledge-medium/src/utils/toggleStore.js\":\"71eefeb3fa2018e9\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"d9623d28057e7571\",\"/knowledge-medium/src/utils/userActivity.js\":\"e1119ccd2ccf10cb\",\"/knowledge-medium/src/utils/viewTransition.js\":\"17f5cb11bb0f27db\",\"/knowledge-medium/src/utils/viewport.js\":\"a86b96e50e6c1d44\",\"/knowledge-medium/src/utils/webLock.js\":\"1d5a2bd5a2ffe8e7\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"2ec570cc222b0f46\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"a7bbc0c42b188c10\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"a7051d381f39ed79\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"c3f4dd47747f0cb8\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"96c33b6f812b491b\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"4398cffa1dd0aa6e\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"2bd38da1d4170614\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"d8feac96622f6ef6\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"eed046dcad2ee9b2\",\"/knowledge-medium/src/vendor/react-dom.js\":\"98240ea3a5948ef3\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"f538b7c8a78ea025\",\"/knowledge-medium/src/vendor/react.js\":\"ea23cccce327fc39\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

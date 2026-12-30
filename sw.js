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
		const warmCacheStorage = async () => {
			if (await caches.keys().then(() => true, () => false)) env.mark?.("cacheStorageWarmAt");
		};
		return {
			install,
			activate,
			handleFetch,
			warmCacheStorage,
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
		buildId: "fcbe43761ab8-9e35347a",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"93c8e856f46cebad\",\"/knowledge-medium/index.html\":\"93c8e856f46cebad\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-DEGsqa2g.js\":\"1184b3e3ac18838a\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"7c0d27de3f141d0a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-O8qdRvhL.js\":\"c6c509be845af5ca\",\"/knowledge-medium/chunks/FacadeVFS-CmiCpAbR.js\":\"7ec373d8139ce183\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BVLORt1o.js\":\"62792f5ffa7c75cf\",\"/knowledge-medium/chunks/MemoryVFS-CDLahI2B.js\":\"2913a52af7a15c22\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DF0LfylV.js\":\"6eed8cfa44017125\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-9aJYT2XH.js\":\"28a1278b1e39226c\",\"/knowledge-medium/chunks/Preview-DmaZKHuM.js\":\"e9c1198b83fbec71\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DeiXBGAt.js\":\"2f91bdc2f93a4fc2\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-bU47BV7f.js\":\"38b720377b82eefa\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-BuNK_dzk.js\":\"345e638badfdff0f\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-Bg_A-zOk.js\":\"1cd6a27701627ac1\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-21I7JIQz.js\":\"cf34fd8fd4ac3c06\",\"/knowledge-medium/chunks/react-B5aMaymw.js\":\"bedc5079acde378e\",\"/knowledge-medium/chunks/react-CT_EZtsb.js\":\"5094120fa783a4d4\",\"/knowledge-medium/chunks/react-CfRFETsn.js\":\"82870f2b2b5fdd03\",\"/knowledge-medium/chunks/react-DMLg2nlk.js\":\"d867b66bbf7729c7\",\"/knowledge-medium/chunks/react-DiI_bma9.js\":\"29d6fa64bc0624d0\",\"/knowledge-medium/chunks/react-aAIlXRrJ.js\":\"053667159e611b5b\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-D5pRuZWR.js\":\"ebd0314695a52f10\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CsfKs3wM.js\":\"ad7823b5d4824a82\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CSJFyDfi.js\":\"8b9975e36a14c01f\",\"/knowledge-medium/chunks/react-qloU10O3.js\":\"d9deb0f86ddfec5b\",\"/knowledge-medium/chunks/server.browser-ORGUZvBI.js\":\"35febd0fec9ca131\",\"/knowledge-medium/chunks/textarea-CbtkCEvQ.js\":\"3ef1acb995ce8dd0\",\"/knowledge-medium/chunks/ui-OpUfmhgO.js\":\"23cb65f92b530c28\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"60f7279c75987959\",\"/knowledge-medium/src/appUpdate.js\":\"ad9288480b079880\",\"/knowledge-medium/src/appVersion.js\":\"fccf9bff33ee84e7\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"f30f60c4c045d34e\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"a37fe0c91d2b5943\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"a97a609832ee8c6e\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"e047f3ea6ced6b38\",\"/knowledge-medium/src/components/BlockComponent.js\":\"4b7335b79e15c50a\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"c2c2b83646ef1203\",\"/knowledge-medium/src/components/BlockEditor.js\":\"e5c1a302365fdb2f\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"fbff6097f4f2ba07\",\"/knowledge-medium/src/components/BlockProperties.js\":\"6273d4a66e142c6f\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"07188ab2430baa6c\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"70ed653ab2e98378\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"fb50cb40c82ca555\",\"/knowledge-medium/src/components/DividerHandle.js\":\"733b77843aec870c\",\"/knowledge-medium/src/components/DraftEditor.js\":\"5169442c668d3c99\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"40a7181d70b66c5a\",\"/knowledge-medium/src/components/GutterPill.js\":\"6dea72198ea0ed01\",\"/knowledge-medium/src/components/Header.js\":\"a3015baeaeb43347\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"1d2d58cc02da2761\",\"/knowledge-medium/src/components/Login.js\":\"666502d84a3702ad\",\"/knowledge-medium/src/components/SourceReview.js\":\"aa6db8ab650688e6\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"f43ac311f3c8f7c6\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"a797e83db2c3a5da\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"bfef53512d27084e\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"b3743eed60f6653f\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"f971f19021e32aac\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"87ed6595cfd5c58d\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"a3d45b713609f398\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"b7db0758c20548bc\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"a9975b160d88f009\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"8dfb291c7e18a031\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"fe027072718db3bd\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"d4be70c0691ab23c\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"d2e2b68e70ea0103\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"2583f9fdd45f6158\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"5697d7fa9121db12\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"b8358a76771b9427\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"d0dac5d772b39df3\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"eaa679ebd27acf4f\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"ec17530ddf6d605d\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"2198940a31138882\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"20381baaaadfafcb\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"a5a2a8828aa42f0b\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"db997df665680bf3\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"b35dfb4ea9518ea8\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"fca940286b7bb4c1\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"9c4efa37e920fe45\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"d6b4aabd0877a1a3\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"1aa39e64fe684154\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"3fbe409334b86ac2\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"8192090521270648\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"e5493e125ba93d8c\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"964fe3d319631325\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"9c3daea5de92f8f4\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"32f2ddba31384644\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"a8033182fef6e5f6\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"367804be6c1d6bef\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"d3fe7ff1b1bd4c47\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"c18abc890de6150e\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"55f7a9fcd60e94c4\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"82dd0256c3f29728\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"f73a471c4246a213\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"058224f506068200\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"485069583846dfc8\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"5ff5f2c08207cecc\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"069fa897ea173ba7\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"5b968af97ede5091\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"da2e1e576f989721\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"6ec48bdd942e489e\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"4d4cd51a37058068\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"16abaae7156f1290\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"6202261dc8a73ddd\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"70e13e5666ddbfe6\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"13b3546024a643ee\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"4fdc9a481aa3c234\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"4ea887da00f3e1a2\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"309b20bf138093e5\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"0d83c2d7647de018\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"d30efc053ed50f9d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"ce12052e648c1008\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"2b24c9847fc59b97\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"dbf7519083492202\",\"/knowledge-medium/src/components/ui/button.js\":\"b5ec0d74ed2d8abb\",\"/knowledge-medium/src/components/ui/card.js\":\"dbbcdec6cc44fd5a\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"a66fce13b4036897\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"083fdc1fc5c83daa\",\"/knowledge-medium/src/components/ui/command.js\":\"6521ade71e176d02\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"8d7713a706dca201\",\"/knowledge-medium/src/components/ui/dialog.js\":\"c6855c302560e59e\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"4bf9ca0c1bee8e31\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"f063768e9effdb98\",\"/knowledge-medium/src/components/ui/index.js\":\"4d08c7658d0596d9\",\"/knowledge-medium/src/components/ui/input.js\":\"f311d16ef916e0ff\",\"/knowledge-medium/src/components/ui/kbd.js\":\"a2db1e4b4b89f51f\",\"/knowledge-medium/src/components/ui/label.js\":\"39a6d76d230a6c68\",\"/knowledge-medium/src/components/ui/textarea.js\":\"e59c5e22bd54bf80\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"179750e60968ad86\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"83be943530799324\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"78ffefc89221700a\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"af5d4c863f74b057\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"2538d26de0c937a8\",\"/knowledge-medium/src/components/util/error.js\":\"334cdc1be334813d\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"8bd6aa98c613eec2\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"ea1fb0fdd47dccff\",\"/knowledge-medium/src/components/util/suspense.js\":\"3341414bf54b633d\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"1a1015e4b61bd3d3\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"0ea364059a6d8e71\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"880f976f7f9e8f83\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"c7c21545f74888f7\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"ee30a35d3d29304e\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"c368df09d2fa7be0\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"60f0d83e72e8159f\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"5cfa568d447944ae\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"e7b7bfbd7f0f4dea\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"6d1fb6829b318588\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"3533333eb8847ea5\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"c9fc3ab53c3cb045\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"c56b7a25bd6a9074\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"05c58a1ea3668e57\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"60eba885df7e0d6b\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"7fb07d0bca0134c0\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"bc675cb1699945e9\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"0c88c9e6b2c0db68\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"c18032150b13c4b5\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"4425ac9bb069b2ee\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"515d751e03c4ff76\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"5b183f669a24f279\",\"/knowledge-medium/src/context/block.js\":\"9f0110d92d22f69a\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"70cbc687a22dd9c5\",\"/knowledge-medium/src/context/panelControls.js\":\"2e87283e6489d7e9\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"c4bb635f91286947\",\"/knowledge-medium/src/context/repo.js\":\"dfb038ca2dd74c98\",\"/knowledge-medium/src/data/aliasClaim.js\":\"af55e10f6ffa933e\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"0ba8f2bf20f1540e\",\"/knowledge-medium/src/data/api/blockData.js\":\"0dad118f54c3037b\",\"/knowledge-medium/src/data/api/blockType.js\":\"755964538bd84899\",\"/knowledge-medium/src/data/api/changeScope.js\":\"07be7cfdb0a3250a\",\"/knowledge-medium/src/data/api/codecs.js\":\"fb079e859af5cb73\",\"/knowledge-medium/src/data/api/derivedData.js\":\"ca95022d1dbc2aca\",\"/knowledge-medium/src/data/api/errors.js\":\"3120616def7dd52f\",\"/knowledge-medium/src/data/api/events.js\":\"8a8f0a0f134f0799\",\"/knowledge-medium/src/data/api/handle.js\":\"821c54553c7cc5ce\",\"/knowledge-medium/src/data/api/index.js\":\"b434fb9fe334cda7\",\"/knowledge-medium/src/data/api/mutator.js\":\"cd5cb7fb50b64c75\",\"/knowledge-medium/src/data/api/processor.js\":\"4053a68b60747bc5\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"84264c75a93930c5\",\"/knowledge-medium/src/data/api/query.js\":\"e847490e87546552\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"a3f2f62a689205d2\",\"/knowledge-medium/src/data/api/schema.js\":\"821c54553c7cc5ce\",\"/knowledge-medium/src/data/api/tx.js\":\"821c54553c7cc5ce\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"1122492d27d578de\",\"/knowledge-medium/src/data/api/user.js\":\"9c50b08c62dd74d4\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"5da45cd70b281a71\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"ee5761307be68207\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"4371882fa11c45a2\",\"/knowledge-medium/src/data/block.js\":\"b75fa67b2e14b843\",\"/knowledge-medium/src/data/blockCache.js\":\"f73e290ada3e3ae0\",\"/knowledge-medium/src/data/blockId.js\":\"334b4a93b84b2f5f\",\"/knowledge-medium/src/data/blockLiveness.js\":\"679db838608b1c80\",\"/knowledge-medium/src/data/blockMerge.js\":\"98606d6bb40ffa8f\",\"/knowledge-medium/src/data/blockSchema.js\":\"fc317a7f6085b4ad\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"8ad5a13e484ebba3\",\"/knowledge-medium/src/data/blockTypes.js\":\"af945d747ef87d7b\",\"/knowledge-medium/src/data/childrenView.js\":\"fe9e85bf60727cf2\",\"/knowledge-medium/src/data/clientContext.js\":\"f0ddd90577c6da98\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"763de967dedc9f9c\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"0c42176d790625f9\",\"/knowledge-medium/src/data/derivedIds.js\":\"0a7338e7eff8310e\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"c9fa40e0bd66488b\",\"/knowledge-medium/src/data/facetBridge.js\":\"40fce1427ad23e48\",\"/knowledge-medium/src/data/facets.js\":\"5f459bfed2988ff9\",\"/knowledge-medium/src/data/globalState.js\":\"ec658ba29f99b48b\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"4f0c8cf7462acfa6\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"170adc4afd65111a\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"42ba2f15ba0b942c\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"11faf0c9db8037c9\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"5e14efe3761528cc\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"aa34adbc8935604e\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"d162ec0b6ec812db\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"8d6c1830c28a2d34\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"876a0e2b89838c24\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"10db0d6bf08cf992\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"0f86444217ba0ffb\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"ca9fb7783a31f395\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"497b540c0d7d9fa6\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"a18474863f80b5bf\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"d4d76b6f5368f840\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"dcfb235d60b473a3\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"3bdeae3b71061f7d\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"c829bf2025adf2ba\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"09dfb8312d775cea\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"f63b54f21b3fb306\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"1cbef4c8032d36dc\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"5906997f5b4d6211\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"2f87b324dd31d0e5\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"8753d3540d8eab9f\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"4855c62450b763f2\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"155efc7bfc5540bf\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"c20396c1cc4dd598\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"efdc37c4f03567a3\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"0a655d7544bcc89f\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"56afc5af6034ebbd\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"6795ad9c2035a542\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"fdd80ab2baacca55\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"90eec0b65d69248b\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"0242a7c87dd1145b\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"54fe68e6dd40c6a7\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"aeb9030a7d026bce\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"dfec55bd721f532c\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"8c5c72ba3acfa9c4\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"5e4f0b95e0549787\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"d3342b4e3f294def\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"f447f77d5b94cfcb\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"dacc04d67d857820\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"978aabe208613d88\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"c9352b74a3648573\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"d556961059960ad6\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"ad1f628a8c4ba891\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"bdabac8d895cdb03\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"d761b317f099cafc\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"8454fbbe683e922c\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"555e7c0de40d4c65\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"8ba5a77bb3839927\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"1271cf6b3d55fd99\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"ebae4f7cc541aaae\",\"/knowledge-medium/src/data/invalidation.js\":\"f2c7a8d3105c6915\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"2a23a5c0b792adca\",\"/knowledge-medium/src/data/kernelPage.js\":\"e0b4187efa02259d\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"6c05d6a0dced8e63\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"021ed26858d14a55\",\"/knowledge-medium/src/data/localDbStorage.js\":\"ec8b56b8ba8ed20b\",\"/knowledge-medium/src/data/localDbVfs.js\":\"483247377d10f89f\",\"/knowledge-medium/src/data/localSchema.js\":\"4f7413dbc6eb2960\",\"/knowledge-medium/src/data/maintenance.js\":\"095ad9a3f177e96d\",\"/knowledge-medium/src/data/mergeProperties.js\":\"06452c647cc3d455\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"0171e3df785e128a\",\"/knowledge-medium/src/data/migrationsPage.js\":\"fe95d1d3c410529a\",\"/knowledge-medium/src/data/mutators.js\":\"52e18e2c2c01ac2a\",\"/knowledge-medium/src/data/openEditorState.js\":\"3b49048162e942b5\",\"/knowledge-medium/src/data/orderKey.js\":\"bbc1fc8d7d351389\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"b9ca41b7ee186cb6\",\"/knowledge-medium/src/data/outlineSurface.js\":\"207183038a9324bd\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"8c2053572e4adca0\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"7ded5aaa9cde1e24\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"0ce23b9b0bb3cf71\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"5fd88d3e30c7df57\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"f7388dd7286c9621\",\"/knowledge-medium/src/data/properties.js\":\"0325bf3e11928b39\",\"/knowledge-medium/src/data/propertiesPage.js\":\"7518a9eb246dbef5\",\"/knowledge-medium/src/data/propertyChildren.js\":\"bcf3051d51b8ea74\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"24c0af88e0f7aa05\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"5d4b6789042e0339\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"1e4df1cc08f08016\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"8cc9912480a55045\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"f09b0b425f61c1f7\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"906891039d557b5c\",\"/knowledge-medium/src/data/propertySeeds.js\":\"ed76f8c36cd21ff0\",\"/knowledge-medium/src/data/recentsPage.js\":\"a8f583596993457f\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"fad7a2d2339a69e6\",\"/knowledge-medium/src/data/referenceBlock.js\":\"187467cebd2a7247\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"c75b14f2908b0f9a\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"527c7a6d13100aaa\",\"/knowledge-medium/src/data/repo.js\":\"953fe157fa51b8af\",\"/knowledge-medium/src/data/repoProvider.js\":\"4ad67a3eb106c3b6\",\"/knowledge-medium/src/data/rowProperty.js\":\"0c8815739173d5d6\",\"/knowledge-medium/src/data/searchFilter.js\":\"cad58f80c713e44b\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"b95bcd4a3bba63f3\",\"/knowledge-medium/src/data/stateBlocks.js\":\"12fb06bafe56e8e6\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"fd640e6494c56c76\",\"/knowledge-medium/src/data/structuralInsert.js\":\"ed66d1f319b87ee5\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"1ca7e09f38306cd3\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"2c51a15d48a8c0f6\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"4f29b5fbe84638b8\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"f805c578f081bf14\",\"/knowledge-medium/src/data/targets.js\":\"9494216cda46dddd\",\"/knowledge-medium/src/data/typeColors.js\":\"de963fb735ef8202\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"d2a4e53b438ddb41\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"d2479f98f501359e\",\"/knowledge-medium/src/data/typeExtraction.js\":\"2e87b15973f7d61d\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"5d237e3d052270f2\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"7f6a5738176ade9a\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b48858dcf0b40234\",\"/knowledge-medium/src/data/typeTagger.js\":\"494b19af37bd0fe8\",\"/knowledge-medium/src/data/typedRecords.js\":\"57bdb2ef8892205f\",\"/knowledge-medium/src/data/typesPage.js\":\"a384ad0ced5e9d81\",\"/knowledge-medium/src/data/userPrefs.js\":\"ca3e5e03da03ed65\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f3ade60f7daa7ad1\",\"/knowledge-medium/src/data/userTypesService.js\":\"73df3895d6ba4999\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"f14bff5d1d21d0d2\",\"/knowledge-medium/src/data/visibleChildren.js\":\"b517c6f5d3c5d98f\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"e61747ef8470b8cb\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"6cdf2255000b0312\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"b3bd331af95bc524\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"f14b0a53c0c01be3\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"0ee87ebda13cf1b6\",\"/knowledge-medium/src/data/workspaces.js\":\"2f1b168c40ac277d\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"71af32898c4aa6bf\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"d1aae07836486449\",\"/knowledge-medium/src/editor/atTrigger.js\":\"0f579a7f54d2349d\",\"/knowledge-medium/src/editor/autocomplete.js\":\"e6e43cb8b6467fad\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"fba162c5621a8c9c\",\"/knowledge-medium/src/editor/contentFlush.js\":\"519bae4516e859d2\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"6c96cc50436a5b7a\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"312902c8c4f4b1e5\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"4e4719561445a4ac\",\"/knowledge-medium/src/editor/insertImage.js\":\"b77da6855264f871\",\"/knowledge-medium/src/editor/openReference.js\":\"7b8e43ebada579cf\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"1d6985b31d041a36\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"41339d5a7af41415\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e1e539b5dfd0bab2\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"07b370fe3c4f127e\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"ca2c535c8fb9c167\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"9d4b44e9eab189a6\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"959cf1b1e757c18f\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"285f3adc667c936c\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"e219e318ab0cd995\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"18c5a9108cee06a5\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"0c4dfbe63921365b\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"6c4f6373c0837587\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"c863f559cec4f526\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"148851e8e0371766\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"225b6012fc7cda78\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"eedb247930e0ded1\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"7264b993bbce896a\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"233493fb18be1be2\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"b1db3385439b3d2a\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"9d2e75eb71450a83\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"e23b36e19e2e64f7\",\"/knowledge-medium/src/extensions/core.js\":\"18fecd240f7bd40d\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"ffc26a618bd92fee\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"6f8ffbdd32299ede\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"23df5176ab2d84ae\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"553321824cf26754\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"2330ace586d53dee\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"d85ed8d803ff2db9\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"5adfe120f8c3b2d1\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"91f4a147380c2392\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"01dfd65f05a2bc5f\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"d9f0650874a78d81\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"6172aa9f299f46a1\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"fa70a73b5b36f8d8\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"6916bb8017c82283\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"688d9123139cbe84\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"8595f6473f1026d3\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"20589d398f527592\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"0e701f874f20d6d2\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"0e1fc308bf4d6233\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"7bce769030a72f52\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"72645d7fbcaa276d\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"2a9c7fd5f6984e48\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"8f0de8efee9909cc\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"1dddedb3072068a4\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"77c2661cd83dda9e\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"facab4bf4d0c6fc6\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"7838c1bc77b5fbc0\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"2449e2545f37894a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"f563b98c8d92ad64\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"6023aba90d71e2c7\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"288d8bfa8c6da831\",\"/knowledge-medium/src/facets/facet.js\":\"3c75437442370fe5\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"921560e3724ea1dc\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"37c16debf7d56f58\",\"/knowledge-medium/src/facets/togglable.js\":\"5e0f1c2bc75d1c06\",\"/knowledge-medium/src/facets/variantFacet.js\":\"ad7e7e498d4e6d3e\",\"/knowledge-medium/src/facets/verbFacet.js\":\"de80eb42730a4b50\",\"/knowledge-medium/src/hooks/block.js\":\"3f46576f9fcf25ed\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"0e092e755cdf6ee9\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"917ead84083a4c15\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"0e45f9c6ff4131b9\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"5813790b0ac4ab59\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"ea4bee9702278349\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"b6d0998ed1e2a3e7\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"79521e93a7c15850\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"9d161c79d1a66fbf\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"3ff25c484dbac5ef\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"51e6047dd73cc953\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"c043c4cd740b347a\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"3ab7777418e2f154\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"35d615927544f3b9\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"57a94070834a71c5\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"10fbfea995a4e107\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"2c72a1d4238095fa\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"99b96fc566a5a968\",\"/knowledge-medium/src/lib/utils.js\":\"f467c631319bc2d7\",\"/knowledge-medium/src/main.js\":\"edd2c8f0f0f1bdf4\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"32e2453d17899683\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"16c96a60c3a654e8\",\"/knowledge-medium/src/markdown/context.js\":\"eed393a6a2021762\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"5b951c0c29608310\",\"/knowledge-medium/src/markdown/extensions.js\":\"e46afdf9062f8467\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"491cc955b38753c7\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"2c21648928a4e4b0\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"4887b82e8428efaa\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"88c05b359aff45bf\",\"/knowledge-medium/src/minimal-editor.js\":\"8d1f737a798d047c\",\"/knowledge-medium/src/paste/armedCut.js\":\"0055d699b0e94ff3\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"ade5cce5a9a65d57\",\"/knowledge-medium/src/paste/clipboard.js\":\"23f4c7b4d33db183\",\"/knowledge-medium/src/paste/decision.js\":\"bb860138f3d7f4df\",\"/knowledge-medium/src/paste/operations.js\":\"4b1b21459dbad647\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"1fc3cd1758a90a02\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"d3dd4a784387ffd0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"e30645e7dc7334ea\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"33a33fdd79814787\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"a58a6c5317ae568c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"23438a38a481cfa9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"dce17a966006028f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"ee6cd8704b569cd1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"bf7cb3f369fcdd83\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"2b0c53ab619de647\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"6cbf25fdd9a38603\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"cff46d4a96e78ba3\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"b1240de2654e6cd1\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"e83c2abe5b656245\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"697a963303b7746e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"3cc7eda7912a4be0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"9602a3f4bc245dfd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"0e4949bd1eed11b3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"f2b11489878690fa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"036686709a6e759d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"9408570e3d9fec9c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"d1db6d4ca74fb5a0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"9f5422283dba3c2f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"cee82857f1f55cfe\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"35ed0ae597131f7d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"1ab01fd4c242181a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"d8cfb8bc17e432d2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"b1645d46ec28dfaa\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"f2494d6ac2e74914\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"e3e1aba5bef6cd0f\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"d27226a8bda25505\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"b0b94566517366fd\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"f7177f30ff22eb8b\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"c8e499ed2326afe4\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"b1c45388765656a9\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"655def7dce0ec03f\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"9718f5805c19390e\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"0b272542efdbb907\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"d8382fb9c36e8576\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"ddb64eadc26179e3\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"6d6882288ebd3ecd\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"88bb489db181a977\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"eb8ec27321b52a22\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"1a332f39e0ac13f5\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"9f761a63b331af7c\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"dae89f1bb8122854\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"f60e49e2a45df700\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"4326430cef550fc0\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"6bbad72e1f271e88\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"c7ed07054f8b79ef\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"cbb5d6cc483d3cb7\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"449adcc784408edb\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"e972a999e1ad51de\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"f9a6124a867a88b4\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"6b86aa1e37e469b5\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"ddc85e6009152781\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"b281536bf3e4218d\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"e882f152377db8b5\",\"/knowledge-medium/src/plugins/alias/index.js\":\"0c18784567712936\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"463e242c2b777b8b\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"84cf758995864683\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"03142a4e3902f715\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"3c519892cdb115f4\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"04170036c94eeb11\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"9982f3cd7b382c90\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"e67ed3a80b8adc2e\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"4aa973c2095bc24d\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"e8a0c76de8b8b674\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"808ba9573ab8ee33\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"d55177bd3a532ab4\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"a3d78d5cad949a96\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"00c1bf55cf90ff59\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"43f39a394b9bbaf0\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"5ba5434d7a9ce4ac\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"af3cbb5bd8c8c467\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"c96e8125840cda97\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"a5156c62fa07d728\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"9f9077167ad3d642\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"c782a1166cf0bc49\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"4203ba6b0f422142\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"b56115ee5f88474f\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"a3a884c22c95d2cb\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"1588b594f342431a\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"af54d06f72e0a449\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"1eb97616998a0015\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"aa45a61b3143efb0\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"a0886e392ee56b39\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"c849e69a624b4f9a\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"9585d0b2c0ba2d2a\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"731fced3cf86b286\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"9cc66f3cce9d2c19\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"5e0a85baf49ac191\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"343a517553a9c738\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"37b677afd399fa03\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"f4e9498f944e4f88\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"ec21259b0b8425e7\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"c4004d270fd40124\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"081ee573163629e6\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"b202d9c9ca93f2b1\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"dd2bf0ff3094a405\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"6cb7ec8479c142ce\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"edb487a6c28e054c\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"74249711f10523d8\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"3ffbe185c2015cf7\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"6a98c37b92bc8224\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"4c2e7f3b6f10754f\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"6ca93bc22f26d9ff\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"1c8e5ca48aa9a527\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"f8c7164c0d7afb9d\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"37e12d728e75d503\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"59783e02b95122a4\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"35860003ad9396b6\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"6cd784b33043fa2c\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"f7e1be2a129a32b4\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"0610aa1ad6699916\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"974be3eb68cba177\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"8be2814c5b95bb9d\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"68eeae271a831e8a\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"fdc29d6688be97a1\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"afd2e330bbbfe89d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"f8dd8013c8822e47\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"82e0e9dd35373844\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"306fa1da088396d6\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"e59b355b7eb4adaf\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"9c9e4caa4f5f0a4f\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"e1e2d2d2ae8e33cf\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"60be9b48c678144e\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"fa659834d94dd48d\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"97e3a3ae1ae704c4\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"cbd02b261cfc34ba\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"dfe933091c01c8e1\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"cef81b5dc503a0bc\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"34c02f32d4775ba1\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"eda6b9d83ef52a2c\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"327eebc5ee2cf110\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"4835635351b3520c\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"e394bcd44abf2760\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"c678302cea9ac5ea\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"6ff9f6c1a5cf221c\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"12f390dbefbed115\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"741185abb5e6747e\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"0de7ff6011e40058\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"9e362974383dc185\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"1a5a24f03fcf9e1a\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"5d7ad6cfed513f0e\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"81b4a4ee26a5578f\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"8a0802cd2c85fbb6\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"710be2b834d1b679\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"6db1d329104637a5\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"891653cfacaee43a\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"1a856dfb3064b724\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"5ffe72a84e036d78\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"550593e80e7a223f\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"5ef87f106347016c\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"1734403bffd0ef17\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"baad71f9b847dcbf\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"01211869a6be29f7\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"0e5798d736a3be9b\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"b7a9d118348694a7\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"ad9935dfb804fa86\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"a1114595ba004ef8\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"69fbe6224dd9cf2f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"ca8af4e22592f5bc\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"160780b55d5d8544\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"3a795aec59ea5255\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"92c24d185774dab1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"6d41388c29e42d3c\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7ccc3bb40080d467\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"c473481fdfc3cf8c\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"99b3c4384f3cc6af\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"7e83b9fabb32e63b\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"5e4eac14a548417f\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"fd408e3faf6ccbed\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"7de3bce3f34425d7\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"1461336ed860910e\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"fd940d25492e0f0b\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"ffee014cd7d1297e\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"9aa8fb869145014b\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"64fed87ffd7d69f6\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"3144ca86fe562a14\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"c3ed6183e885df00\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"34684834d7618400\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"c3491814cf8a0fbe\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"a379f6901fe09143\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"4152ba60f1056139\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"8394eec5dae6d28e\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"4d25d2dbd5c984f1\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"9482b2336c75de1b\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"521299a35dfaa6cd\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"a061302ea3e09100\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"972c78d85359daa3\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"d08c66d261ce3ba9\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"a6ee281ffe1e6c57\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"b43c135c37332e76\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"d3e73b4a8b2461f5\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"09afbc3e945bc311\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"b45590f09b91977b\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"bc7fc44a2de44343\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"9ed7806d2acd4f77\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"937cd077669fe6d1\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"5b65e2a357db2a0a\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"0a95dd59dcb04002\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"1151c0a05c84cd26\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"57449d3a75550812\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"faba69de9e79e753\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"ba6c15706f20ff88\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"e1d8738b9546395c\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"b932841696dc31f8\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"2d42a0d662b505a2\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"7979cba1bd7a7413\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"42d8e1d9e2d2396b\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"eb6a001fa2083a11\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"df1b2b9bbcdc0377\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"3e6f62bb7819d108\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"e7b8b6534f5afaf7\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"73957b9331bd87d5\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"3c85ae8cd6cd0065\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"fb765e95e6183289\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"5394e72a6ebaf6d9\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"4f5e2e767ccee431\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"7438ba9a68a65219\",\"/knowledge-medium/src/plugins/command-palette/ranking.js\":\"dbc53849d12888c8\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"1cf0cb3022d692a6\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"50776bb98442089a\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"407df1756f71fcfe\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"8838a137ee7bef57\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"7b4b7ff799c81f1e\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"18d86672baffe44f\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"00287fcb2e0900d3\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"31dcbca7cb06b160\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"8f92496f096f323e\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"66df8d25be70789c\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"3c9f7d6c2596a58f\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"022fc28b64d59005\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"01c4b93a10ba8571\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"047af2b1db752138\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"4d7c65a5d17b9047\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"870a14ca5df6b016\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"763473efb379ee51\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"d5f7212e4aab545e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0349b7325c791ac3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"7ad3fa2ceb9d4f32\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"45e73db4486f3a4e\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"031feac3278e55a8\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"38a9e16b1506b2d9\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"760733c04fdecb32\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"f1ac94c0ddceb7b7\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"956851feaa13e834\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"94438132fada8db0\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"6843997a404a4b8d\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"c156c95e5a5c414e\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"2b944d1e227a3cc7\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"78f2ca62fd2a49c4\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"ca4740985b7b6839\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"639a9c423bfa15ea\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"7951ea52be6ef346\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"e2a64b20db97df07\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"520b5699fa00e099\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"a9ae52f4ec862054\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"7cadf325c705a443\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"6e018de68a1e2b32\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"6d394d63eef668fe\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"7651fcbcc7641421\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"5b4f3b9ec46c80db\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"bb231ca9a14ee985\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"acfc90a3c3d8bf4f\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"24b99fad3163f251\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"4f6c91f8bf548116\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"6c65a95b5f40b3fc\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"5ce379595264bf19\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"e9cb348d9c32080f\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"d09fcc1d04d50d32\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"bf6419c7160d8bfb\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"2f9d6f5296d38bfb\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"5e23a5014f2edc26\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"998ed11d2d61f7cc\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"38240a73da025169\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"03338c41bcc5b6c8\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"3846f9ffb6641da2\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ad03c689967cb70c\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"511808531131797c\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"7426576b186503ce\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"e278a9d9b3e7e189\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"221c983dd012fdb1\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"9c571597abed1af1\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"7d4429618d6a3a90\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"4df287fffae53afb\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"96c1d0ca01c1d532\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"06dbbf8be888ba3e\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"9a2181954c11d550\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"991bd3203c789130\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"704f83bd3b2a4b38\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"74fa5e39f261941d\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7dbb8c80c73b69fb\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"ed48d52e2b0d01ed\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"bb3b5887cc8716f3\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"d77a439691475903\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"bfc64601075a4150\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"a65775e7a450422d\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"5dae40398505a426\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"da584bfd6ed5998e\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"e7c9bea3aef8d00b\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"8b4526570efdda72\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"458376a95e090de6\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"1327b362e624f874\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"3d624b5f857a656b\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"c4cdaf484ff7ce75\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"4fb35eff82005e39\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"75ef5ed0a988fbab\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"78c3d8382950efd1\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"5e47f635c9c193c3\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"d1f545d69ab7dd39\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"2ff8900c5bfa7cd6\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"860dba3ba75f8bef\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"4939bbf4f2155ddd\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"3faa49b2708e7e91\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"4f819650260fc175\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"92296ddd22a869f4\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"8bca1b9b24fa903e\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"67cac20e4eb981e9\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"eb7e1eadf502c102\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"8dc2db8fa4d15533\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"6c50d8c91b1a94b9\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"d6d37d55c07b7407\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"1fc5fda121e6489e\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"e2b141fa83e9ac1a\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"cde41a812db9ee3c\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"79ad8cae7f8ae36e\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"b6d234a5a5d71505\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"38d597a222b79c75\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"419d8d772dd05f82\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"faf193b5a02f373f\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"974df23d28ac2db7\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"83e24ec2d93a1e60\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"a69962ede3aa7794\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"0abd934fa0bd4b90\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"ba073d65d1102fb4\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"4606a826c70260c1\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"55db96db17b194fe\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"895b3adfe83c9cce\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"ccbd25c3e44ae76d\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"f08747259d17ba68\",\"/knowledge-medium/src/plugins/geo/index.js\":\"025e6efe5584b3c6\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"08bed5c10eb60c37\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"250de3e759e60a17\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"9cd48293ba4ce9b0\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"cefaf869e973cb7b\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"e4f2285f887be056\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"7e68f56c927f2d8e\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"51997d04586e76c9\",\"/knowledge-medium/src/plugins/geo/query.js\":\"a4a952522073822a\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"7472607113f4962a\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"0e91250c008663be\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"933a857f92242ea3\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"6782a30d77932308\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"66eb47e435b113c5\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"b6e2a1a7a0ce5d58\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"5f643c7500a8bbac\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"46083b3382e2ce8d\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"6d550990a83f3672\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"383f77994a3a9a67\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"3f709f666e2bf06e\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"07c83ed51c01f027\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"bb31cf8695bfc5e9\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"bc131ee3e3bcd709\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"8d1f7dec35b0ca51\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"49942c1617e40311\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"9f139bb33a6cb0f3\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"c0a835d9f3a6b8fb\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"13b1db205071a196\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"e168ef21157ce562\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"d78454a935105c40\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"64c98bee9c2146e7\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"aa2b9db2429e302f\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"998ef2d50a5f87b6\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"aced428d9edc85a2\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"d2c1af56df719700\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"850aefadbe51f851\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"e453e5bcd74fface\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"8374e489733d28da\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"a3c9443ff8d1475d\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"6ad3added40006d0\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"2a99d004d6e067a5\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"44f3ae4424184384\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"72fb1d48137512c5\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"fd1c8ad66ba32f24\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"316db3b7e4ec5738\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"dd80a9ca0cf4bd99\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"d13b95b2effca288\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"2cac739e9bde2404\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"b904314c5d4f346a\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"52709bf33b2245bd\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"0abd500bfd3c0651\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"f3af75ce52ef8ae8\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"85125e30226c5a49\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"02bb7bae58451c45\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"59c736918140dc1b\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"82ed92f329d357ce\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"73758fe8125c6b3b\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"0836bcaf5e1a3814\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"a54a95a0fd9537d0\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"955397f571f20540\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"587ddf44783d80e5\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"873015b87d00f23f\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"67493dae52ba7324\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"24b92c5056d67917\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"9291ff0bb8caff48\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"daee9a3f775941a0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"46e4ad9ba9a7021d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"aee4e9ff2cdc2352\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"a98b4540244d55c6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"412fbb99a406efd2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"2f9e236487e8e979\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"92ced68c140a0995\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"88565c7ecd080895\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"18974af01e18d386\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"fe34426f6e941a3c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"530933c56be1f513\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"d82bfdbfc109ddb3\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"2ba2f87aa2e467d7\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"614ffaefbb68c64f\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"10b1a48deaa1ae99\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"8c1283d84910c885\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"00d5dd55aad8b10d\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"2f7a1e28a6d4d824\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"452bb2c6ba462ca8\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"059ad8d7e02e04d0\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"248855011218aa03\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"00e1397d44bfbbe2\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"1491c16e1c1b8fac\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"d2a93043bb640822\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"f307e1aa89e98872\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"e7e1d510a83aea67\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"e77a587069ef2c70\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"304157fda4f1dc74\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"c6c9bf09d9512711\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"6750ee89cc1d1a36\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"72b2bbb9cc0a4ba4\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"c89513aae13b8d35\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"4f9dceeb071643bb\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"4f9051c51e95971c\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"09fadbaaa63bbd55\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"d0a9901f3162f920\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"de41f80cec10979c\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"37fcd36615a1d539\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"ab4dc9342cf05b8f\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"d71876fffb3c0682\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"b5a2119e91c3d59e\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"02b116a4bdf8f4f6\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"eeac16b1d5aff43f\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"f540459353a7d2b0\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"99560d8f49c70caf\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"9ff925eb14459acf\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"82712c5534f11548\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"5c42b746f8d731f5\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"dc6277401419b25d\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"4094f3c8d5dbde1d\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"0faee54269114d78\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"a03e1e946e492d8f\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"ae51ced6f5ea5dc8\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"1394be4e9ece8969\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"3ff85a5747992d50\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"ccd937cf78db5d37\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"09489d8cbb67d548\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"f821d2ec7d1a4761\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"e6f29d69dfb396bc\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"6698e67f40216279\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"71e9b5646004d3fd\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"425e941863d2af12\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"f727b97f3c05d1c5\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"38347025dd9b43a5\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"77b7703b2e88ae6d\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"1cd4b8590b7fe0d1\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"ac23fa5622c8be08\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"9ebbd72be82579de\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"404753b078915eac\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"2a405072d046e64f\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"d940a85ec0f64e09\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"5863493b12891b58\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"2fb58d642c8c9661\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"79f7f9d199e91e3c\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"faf8280c85512323\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"12d095466ae0ae0c\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"2ff071d9c335b89a\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"1a2cb9a39a1032b0\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"93fba3607e983e81\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"04357d6742822f60\",\"/knowledge-medium/src/plugins/recents/index.js\":\"a6a0b333d69e2bbe\",\"/knowledge-medium/src/plugins/recents/target.js\":\"d8b9ddedd03027c3\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"4f95919f739d3af2\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"005d01855a689a0f\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"4ac4f59122077fc5\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"5051a11af9c4bb81\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"c76b1f8adf82bb9a\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"99969214be70b794\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"be0db7fb7e5947a0\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"7241a6f177ceb7fb\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"a849680906e2f7bb\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"b694b0da19335ba0\",\"/knowledge-medium/src/plugins/references/index.js\":\"5a66d4efe2a89e81\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"86bdec8dc83049c3\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"7c04e10859dab2f7\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"24e7d66b70f2397d\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"6782796c9a36d35b\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"beecfb82f9096dea\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"91a0eebf17aa9031\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"f4e0e750798ae627\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"72c39e6f73ddfb5b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"dfdbff20936d5c69\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"6dff53868e31df7b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"5eb807dcf2177902\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"64779fb03ec7fd3d\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"1679a78a1b5d983a\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"0ce7bda81bc7bbf4\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"51c8b7c1fc2e713a\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"9df2cfae00969926\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"392c275995e6dcfe\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"2223cd576f74e894\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"b70d66b0e69d18f6\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"63131de21ece64c4\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"0720b54ee6ee1b81\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"4f4db86eecdfa7ba\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"ecc981a6cc305ae2\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"6ef3321d4a428f17\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"a1b80fbcb88fb66d\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"c75c539b10e5bed7\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"5a1816d863fca14d\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"0f42a5459593a395\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"b0b39ca9396e858b\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"5acb8b2c8eda5bb1\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"07779cf90e7d2471\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"092c5be6fd88ebd8\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"4e1091cb5aae55fe\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"cf3fd9f05135de42\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"b20050a95d6c0818\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"daa0a6aadc9a7e4f\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"fdb588146316c8e7\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"54136611fdabd11e\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"249f84a53cd6ea62\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"3d745a7a3932d1a6\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"879ace84fc172cb0\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"44469943345ec540\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"080ae03b2388eb24\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"237405752fe48317\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"f418dd689c0d08fc\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"34f45685fa802b6b\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"6dfdbf01d1453fd9\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"c43c618e3a0a0db3\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"3eed6fed9f446069\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"4a667483a09b62d5\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"86341452c706ad2b\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"5efcb10606971db2\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"b96c1d7d891811f0\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"068288f9e6f6cd4a\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"47006aaf6fb60e79\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"b09c52a864bc256f\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"1a598b46b200404a\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"0a9880a9eae7f4c2\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"7f09d7f09e12ecbf\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"f29291917919e096\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"cbcb741bd5009fae\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"3563d68608f31776\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"f5ecad852888ba2c\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"30e3e8b39c5e813d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"bebc84e55c45397b\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"a087781d5ac1711f\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"bbdeeeda1a4be349\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"cf3ccf24cdee2db9\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"40e2c57153c80124\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"9f44484900d7f260\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"20bc1420fe2aba5d\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"70dc69b2fa07c3d2\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"31eb6a003f53f244\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"18f101fc1e1792aa\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"028e277803f1000b\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"f70e6435f421beeb\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"198fd542e1d663f6\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"d38ab555ce9d5040\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"95a43b5c0599a66c\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"ddb8ff480c0c97c8\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"dc8601a81a014c2c\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"8370f7991785f189\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"f3bb4e73594458c6\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"bb9702756f3d1571\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"a999511fa150f80b\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"decda0fbdf16319b\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"164f5ae325776d0a\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"e5385049e982588b\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"d9867e735115be0d\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"73a5e5088e619d76\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"69b0de99e735320d\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"81662305304984c3\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"80598b77cf831303\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"e8759caf76902f4d\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"091ff044e7416276\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"1e802b10e182edeb\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d75f928aadb8e141\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"6e5d9979bfe00f47\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"3bb497db1b170c08\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"36818603340f9f9c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"c8283aadd9d84cf7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"82facc47d3d7efb3\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"49ba7e23acf6f3b5\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a240737bd038dada\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"2d682c0ad19630f4\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"3c6b841604cf0162\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"285cc3afce2b87a1\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"8505693c2e996af8\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"fced5e642c898309\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"94ddc798a809f6c1\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"7d7af17f1fc6a68c\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"5e258caab36cf57d\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"0c7caf4c62974b87\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"7d0f3084643a86fb\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"1216f046cdf81c17\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"1f590f3d1989d121\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"643ae97996fa182e\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"e408e2e4f019e069\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"8c129bfda20ea319\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"bc37774865206e1b\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"5f7f7abb59cfb07a\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"4fbc34d09b5b411e\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"d1e02fa926ade906\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"7063815279de22ed\",\"/knowledge-medium/src/plugins/tables/index.js\":\"e15a90b072087459\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"2b8aa508f43646f6\",\"/knowledge-medium/src/plugins/tables/model.js\":\"758eb5b76ab6f7c3\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"66d21adb60160264\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"4b9fd424f397d46d\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"fe13164d63c0307e\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"b09f134da70be1aa\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"9578357164d4a6f8\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"0d1582372cde892a\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"340bdeefbbdbe818\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"07131918d45760f7\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"63bc6ced69fb4a3f\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"f03cd4100d1afb05\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"b19aee6f41c7c900\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"42c4afee315d9c94\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"ec62d19d2b6910af\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"c1d5101f96fcac05\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"03e8f1d7b9e7260e\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"d1813d7628e6fea8\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"407ee3dcdfd654c5\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"0bfcab0fa430689b\",\"/knowledge-medium/src/plugins/todo/index.js\":\"b1b18e9b28183c01\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"5059650523d61e6d\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"dc88f1406a1a7663\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"52eceb82c5c10431\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"7050e649dc72a43e\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"efed4149190b5cf1\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"88b1c084d23e092c\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"4754efeb1eab6cd3\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"6e9d155c56e66773\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"651c84ab5adca238\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3a251519756244ef\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"36368640c73ea2d6\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"2927da324bcb956d\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"6f474cde07cb6848\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"939426d62e4d32a1\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"1068dd3ebbebb6b6\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"bb1d5948bb763f96\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"244f352d2e8332df\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"983989dde31a2a47\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"2910894c2023ad71\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"b900f3b65da03b25\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"6250849c18942bea\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"b88c9f7d926a5ba1\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"5ca530af392381ea\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"f8dce856b07d4309\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"0ae94d1184045519\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"5398f73cdce21cfe\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"cbe420df181b7e51\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"fbd97d351f0a3cd6\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"5e384b4fc963d531\",\"/knowledge-medium/src/registerServiceWorker.js\":\"79408caa8b7a9280\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"4bf15beb1050871a\",\"/knowledge-medium/src/services/accountSession.js\":\"ad4e7bb637c37f1f\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"8b0a45051a3388eb\",\"/knowledge-medium/src/services/authStorage.js\":\"8a2e005032ec188a\",\"/knowledge-medium/src/services/powersync.js\":\"84379bef69fd2440\",\"/knowledge-medium/src/services/supabase.js\":\"95b9a2d8bdeb835e\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"9560e56289b668ca\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"2ce4511ecfd34ec7\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f5ec50fc6db7a21d\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"fcc76086f3fd69dd\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"bb5e91919b979a60\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"642ba4142e3d1aab\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"b9984d120cf8c347\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"9e81286789ada1c9\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"dc8e2fcf9c36f145\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"b3386cbbc5c5cda7\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"d5908257cbacb21d\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"245c53862596792c\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"ca9355ee803bdd11\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"0a626038a2a6ef04\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"4cda1693b21d26bc\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"1636262cda913a28\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"17fbf9f859e0c0f2\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"785497461e556766\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"22d20a3b831d36ac\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"8f9047fe789c83e5\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"3aecd905cb40f105\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"f6744ff31250f45f\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"b3a8629cfd00148c\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"c4c81a284f320b68\",\"/knowledge-medium/src/shortcuts/types.js\":\"6d381cc751dd1186\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"0426e06dac46857d\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"54e52c666f997e86\",\"/knowledge-medium/src/shortcuts/utils.js\":\"3caf283fa4248439\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"97ee9503893bd72d\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"442253a25cdb6720\",\"/knowledge-medium/src/sync/byteTransform.js\":\"588156d7f3734823\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"9615add91d6ec1b7\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"f85b7e2ee117813f\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"cbc5c183f769b1c3\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"761afedaf7487d62\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"c4a939945aced5f8\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"36eedb2ba982a102\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"c263884f00866912\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"5cfd97ca7e9d9e1e\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"97b3dfc63bb5f672\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"fce10baeb52b1a9b\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"000542b8248ca941\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"5a427352af82d578\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"c6ef410263504b21\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b10f8713d4de5b76\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"5e6de41051b46524\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"3e223590f90c2329\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"22fb829456b9944f\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"3acbc22b01333840\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"a540eba0bb3aeeb6\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"e514d59a19cb0fa2\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"8c7adbe7345db562\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"df171e86e19d78a2\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"1ffa45fe5b41a6aa\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"0b562c08c769a435\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"57f2ac27534a7db5\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"bb640cb94f3d0647\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"16cedec43f1c560e\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"93ff1d92f0ba5318\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"c2da8fbc29ce6ea6\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"436c95b15b5d035b\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"f9227e18224d4338\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"47f3c827eeb33942\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"1409c759f2ca33c7\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"d0ce7373fc1d3cae\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"c2da3e7dadbec55c\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"7dc500cc13325cfc\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"d2535c953d747653\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"3bb76ebd96395c34\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"f3736a75925c5eec\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e535476a883d6a3d\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"c18ef8324256eb84\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"1650e765e0069c56\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"9b09f13b408dc9c1\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"9e34ab84478c4232\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"509492207887a166\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"bf5383a867ad5adc\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"aca9386d5d1ccfcb\",\"/knowledge-medium/src/sync/transform.js\":\"19c00cdf11b59bb2\",\"/knowledge-medium/src/themeBootDefaults.js\":\"a67201bb22b2e6bd\",\"/knowledge-medium/src/types.js\":\"0810528e91b45ff7\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"fe226fb02a721040\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"f9bdd1d93465abe8\",\"/knowledge-medium/src/utils/array.js\":\"94407360fa91dce1\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"905e3a94ff4abc96\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"92c34ec0c0044249\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"3e141803d9a79b4e\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"c814df197d06bcd3\",\"/knowledge-medium/src/utils/callbackSet.js\":\"09e71594370644ad\",\"/knowledge-medium/src/utils/clientId.js\":\"dbec5ca046a65475\",\"/knowledge-medium/src/utils/codemirror.js\":\"7261615eaae93ddc\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"8fb68cdc46ce672b\",\"/knowledge-medium/src/utils/copy.js\":\"b851c187abb01b5a\",\"/knowledge-medium/src/utils/crc32.js\":\"80c25284c40a7ff0\",\"/knowledge-medium/src/utils/dailyPage.js\":\"e7a989b383f320c9\",\"/knowledge-medium/src/utils/dbForensics.js\":\"996022d29577495b\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"52c1409feca0862d\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"483f1ffe899c9a01\",\"/knowledge-medium/src/utils/dialogs.js\":\"5ea3a83ab43165d9\",\"/knowledge-medium/src/utils/dom.js\":\"570a244b3c5d35e7\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"dbecee2c37c07964\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"c86e22288ca87d8b\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"f36ca4a3f61b6066\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"531c2730253b3401\",\"/knowledge-medium/src/utils/flipSlide.js\":\"85c88fc7f5c022bb\",\"/knowledge-medium/src/utils/fnv1a.js\":\"56db4f21a4f5441d\",\"/knowledge-medium/src/utils/formatBytes.js\":\"633c03f3154919da\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"499ff8cae35e127c\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"4adf253d4cdff067\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"c4200ca8363fa4cf\",\"/knowledge-medium/src/utils/importFile.js\":\"0d8da98d81209970\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"e7cb937b3f99161c\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"cb6e63eca0b57a06\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"77b22bd83a21f517\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"11ad8b028c210ee4\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"283c19bf46d485d5\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"448d7b04eb96224e\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"b467c64e09544447\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"2e14ff5873941de1\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"bdf063d491ad1b23\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"64eea1d9f0e72ba6\",\"/knowledge-medium/src/utils/markdownParser.js\":\"51b8d2cdee2c80b9\",\"/knowledge-medium/src/utils/memoize.js\":\"647107101967db50\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"2d1f2e157787d1b8\",\"/knowledge-medium/src/utils/nameList.js\":\"cca23e2921401a9f\",\"/knowledge-medium/src/utils/navigation.js\":\"51fd41d33e74efe7\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"44742a57aeb3adc2\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"155b0f8bd6080934\",\"/knowledge-medium/src/utils/panelClearance.js\":\"c22373f43c034c22\",\"/knowledge-medium/src/utils/panelHistory.js\":\"98c874e799a41036\",\"/knowledge-medium/src/utils/panelLanes.js\":\"05c9f935a5064e10\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"3713a68e92b2726d\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"2ff624a7010f15dc\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"fcec0b4ed8e6da7c\",\"/knowledge-medium/src/utils/platform.js\":\"8084ebe665787263\",\"/knowledge-medium/src/utils/pluralize.js\":\"dbdb77e6d88a4669\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"8f2d1d74510c4093\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"c37533e3cb4779dd\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"36ce0a7c35a5988f\",\"/knowledge-medium/src/utils/react.js\":\"45b351ad3f4ae1a9\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"5d3a05fae2305eaf\",\"/knowledge-medium/src/utils/relativeDate.js\":\"5da5863461e81a1e\",\"/knowledge-medium/src/utils/relativeTime.js\":\"43f487211d0a7a50\",\"/knowledge-medium/src/utils/renderScope.js\":\"ecda163fe1a67ca7\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"980cd4cd6fc40b46\",\"/knowledge-medium/src/utils/routing.js\":\"094f69e2a26395d4\",\"/knowledge-medium/src/utils/safeMode.js\":\"655508df3f6687c1\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"4055e9437c31e776\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"72964cac088eaf27\",\"/knowledge-medium/src/utils/selection.js\":\"3b8b99fb3314b281\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"00211d5b6eff30d4\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"3121690d056fbc05\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"75ab14a8faea9913\",\"/knowledge-medium/src/utils/state.js\":\"059e2c782e8ae665\",\"/knowledge-medium/src/utils/string.js\":\"9a05771b1f8fb607\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"36c48af7706a0f9d\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"38bcdeb8aa10d593\",\"/knowledge-medium/src/utils/toast.js\":\"da82a5120ab5bdc1\",\"/knowledge-medium/src/utils/toggleStore.js\":\"719d49ce576f6dd3\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"73f9051c4970e7fe\",\"/knowledge-medium/src/utils/userActivity.js\":\"ddde054b2c795663\",\"/knowledge-medium/src/utils/viewTransition.js\":\"71a86e139d98866e\",\"/knowledge-medium/src/utils/viewport.js\":\"b7172c95d9a32eeb\",\"/knowledge-medium/src/utils/webLock.js\":\"4c9ac5f3afa97b3d\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"ab1c2a1d980f6a39\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"e603bf95d438ba7a\",\"/knowledge-medium/src/utils/zipArchive.js\":\"f0786148a3571904\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"108890dd1225e5ee\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"3f1f25ed3e4a2600\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"f6f57b3b9015f9d8\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"766a413d94e8cb47\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"8ab4e16a4c165093\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"141f3a7a41afae33\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"6258eac1c44c232c\",\"/knowledge-medium/src/vendor/react-dom.js\":\"c8dd37c326468f44\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"f883551cbd1c20ef\",\"/knowledge-medium/src/vendor/react.js\":\"cd3775736d82db93\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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
	sw.warmCacheStorage();
	mark("evaluatedAt");
})();

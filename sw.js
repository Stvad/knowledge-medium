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
		buildId: "482af4006fbd-eef7c231",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"01efa18ff0f917a3\",\"/knowledge-medium/index.html\":\"01efa18ff0f917a3\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CgzyNs_L.js\":\"e18c64efa1474840\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"2d3bb1e639c50d23\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-BQVkT8UZ.js\":\"85ff3f5ff5021c0b\",\"/knowledge-medium/chunks/FacadeVFS-C7NFrBiz.js\":\"7226853e9dfb4ee8\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-DnqqPEUA.js\":\"02a55614fc7335fb\",\"/knowledge-medium/chunks/MemoryVFS-Cw-mvisO.js\":\"361fc06e7b3bede6\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Bv1UFNjR.js\":\"6c4192f0f9a7a41b\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-DJFl2IRP.js\":\"cb56659c5fec12f3\",\"/knowledge-medium/chunks/Preview-gbHEp2jF.js\":\"d54c18a68a76ddb6\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BXoz0ZgU.js\":\"a8b42255a44b7f0d\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BuMKbsZo.js\":\"aeb9f7e6f2a1d747\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-Cg7aYyRm.js\":\"f482684e7711251d\",\"/knowledge-medium/chunks/freezeExtensionImports-B98nWjAD.js\":\"40cf5d0e72654434\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BNQI8hW6.js\":\"3b2be46151b27417\",\"/knowledge-medium/chunks/react-BVPWirTp.js\":\"66856e5458b91cf4\",\"/knowledge-medium/chunks/react-Bn8gpxXo.js\":\"1a399cc2db4bb7ec\",\"/knowledge-medium/chunks/react-CZnWZgw9.js\":\"e31d8be81b6074d9\",\"/knowledge-medium/chunks/react-D3JSi8Bg.js\":\"1dd6bf797506c353\",\"/knowledge-medium/chunks/react-D7zr6dzS.js\":\"6c5787ba0549e860\",\"/knowledge-medium/chunks/react-DPo7OdiJ.js\":\"5fb851ea30c076b5\",\"/knowledge-medium/chunks/react-VPLtPIbC.js\":\"b4b16cc2bed19fb4\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CmMFosoU.js\":\"fd509c9509d7ef76\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CaJd_s3f.js\":\"fe39a60dbb28f93d\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CozDOVp8.js\":\"f7c1ec38b43d7b74\",\"/knowledge-medium/chunks/server.browser-DeXlQMuR.js\":\"bf8e4f724ccf2ec8\",\"/knowledge-medium/chunks/textarea-CLIB7mX0.js\":\"83172d755ecfee97\",\"/knowledge-medium/chunks/ui-EnElc7up.js\":\"64d8a3aab82ce4bc\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"f3fc2fc481e2e249\",\"/knowledge-medium/src/appUpdate.js\":\"ed752d400278ab8d\",\"/knowledge-medium/src/appVersion.js\":\"674f07fab5bea203\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"87369789261a92e2\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"6da4eba03786ebee\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"53ecce7a257cbece\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"9c9daba98f300dec\",\"/knowledge-medium/src/components/BlockComponent.js\":\"080ee56622647fcc\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"7e5a0cc942da2072\",\"/knowledge-medium/src/components/BlockEditor.js\":\"31c8baddbbf4a294\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"460f6644b428d3a1\",\"/knowledge-medium/src/components/BlockProperties.js\":\"0078c921e21007c9\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"1ea8b4a4dc7d3316\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"481f5df599dcffc8\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"dcdd525bdd3b2200\",\"/knowledge-medium/src/components/DividerHandle.js\":\"1bb94d118980c710\",\"/knowledge-medium/src/components/DraftEditor.js\":\"1a84125ba30d5974\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"9d56ee35a7785e59\",\"/knowledge-medium/src/components/GutterPill.js\":\"66ee75fd9b831fd5\",\"/knowledge-medium/src/components/Header.js\":\"7fe98c7729e7511b\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"ff3c6d71c9df75c3\",\"/knowledge-medium/src/components/Login.js\":\"0a05db464ea19a3e\",\"/knowledge-medium/src/components/SourceReview.js\":\"5630c8383e7a4dc8\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"69c4a37204de1888\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"2a39c1d7795b29cb\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"55beff2dd2932556\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"196c55102e13f10b\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"a6ff7562d6fc11b6\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"0f0909e705228050\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"b20c9e51590ee80e\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"a77f80ea1aa78a81\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"43217cdc1a86f1c3\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"d0f64a20a6808a4e\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"84846cda85baf465\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"836112fccd05b001\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"1e1117e7d21d16a8\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"beedffc5efaa897d\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"a4d9a0f648ab6743\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"6065963a27181f8e\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"431ba2ecbcada2e9\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"7c543b0b571171c3\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"72cb862e7ac229ac\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"13314aa5494ad409\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"c12330ddc3ca792e\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"7bc9870be3c59f06\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"2c7fd01fe400957c\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"17519e436a5f2068\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"c1709a14cc6720e8\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"e85bed4db7e566e4\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"6a58bdc95b6c3541\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"887ac10305038c3c\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"980a8581e00c94cd\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"1802da701d4f250d\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"ebe72edc1bb17b0d\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"458a521a59bf6368\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"e4ffe4a5e8fdcea2\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"0c6e2bd1c59c2dd0\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"b3782c14b6e5941d\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"6373b64be1b7f7f5\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"250faec2f7d6f982\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"b504fe5f69eab43d\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"690aa5922323f172\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"f50dfdc418c2dd04\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"8129f4634f1e7161\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"68d5fb1eb6e8d7b0\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"413737d8ac66d5d7\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"186dff1867a89f9f\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"0a661b2efef4c341\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"a67318bf1536252b\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"afad627d23969025\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"cac889828921c269\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"a086523f1ddaa2b6\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"40ce5a50b86bdaf6\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"6301d69f69bd7b01\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"fbed42eb14b5fd6b\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"495e80cb57248e9b\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"a3b7270d3941809b\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"cd21ee29359cc9b6\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"f813cf9de0653f91\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"35917e36c6ad923a\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"2ec9ef3628a1efbe\",\"/knowledge-medium/src/components/ui/button.js\":\"a522feb238569d43\",\"/knowledge-medium/src/components/ui/card.js\":\"1a61206e9e61108c\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"94b1843b7cfb995c\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"515867af6205e233\",\"/knowledge-medium/src/components/ui/command.js\":\"ff8661bbaf28b115\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"83d08842347f2bfd\",\"/knowledge-medium/src/components/ui/dialog.js\":\"9ec486039c075b70\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"df0a040b13aa9d0b\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"853e6ba2945ae9c5\",\"/knowledge-medium/src/components/ui/index.js\":\"691d5506e83c3b63\",\"/knowledge-medium/src/components/ui/input.js\":\"392a5071d5fde0d1\",\"/knowledge-medium/src/components/ui/kbd.js\":\"7f77f86ad0994ff6\",\"/knowledge-medium/src/components/ui/label.js\":\"3f3f2f78dcb31d7c\",\"/knowledge-medium/src/components/ui/textarea.js\":\"584d2948565b0e81\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"1421478c8b90b106\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"6a5dfedb374f1ce7\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"a3f5355a05de89e7\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"913b626b120f6934\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"24d0e2e3450544a0\",\"/knowledge-medium/src/components/util/error.js\":\"695194c36924e4e0\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"d33b1668f16ebfc2\",\"/knowledge-medium/src/components/util/suspense.js\":\"8bfdfb3607912ca0\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"dba8077fae736a9a\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"3fd3635a2da10bf3\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"a5980d1cc9d12c98\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"dd300aa0abfb9a7c\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"25e3d9f5fede232b\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"0d2c1381d77f08b8\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"75008910483ef90f\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"919fc361f32df2fa\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"0b70beb76474843a\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"b8ff2d12defb02dc\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"f768e11094a9db43\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"f840db9bb39d07ae\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"0fb08fac71c0f2cb\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"75120ccf19bbd25b\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"afc44debb07da5ac\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"e0fb6ad15daf64ad\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"b2e391a1151bb059\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"945a670d259d7d57\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"3878e6c100eb6f49\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"49c65b1d6ee4aca7\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"65e2db59f2cbde50\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"48e10a88c76e182b\",\"/knowledge-medium/src/context/block.js\":\"801f9d228df9d71a\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"b10f9c4e1c1fec1f\",\"/knowledge-medium/src/context/panelControls.js\":\"7697b96802d6954e\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"de0b94a27ca9a911\",\"/knowledge-medium/src/context/repo.js\":\"652e7b3254b94b4f\",\"/knowledge-medium/src/data/aliasClaim.js\":\"c8b39a8d3fb180ba\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"78f4004d235d7427\",\"/knowledge-medium/src/data/api/blockData.js\":\"c07cfdd5c81a003f\",\"/knowledge-medium/src/data/api/blockType.js\":\"5a56ba74dce5838d\",\"/knowledge-medium/src/data/api/changeScope.js\":\"dfebe2bf1970c464\",\"/knowledge-medium/src/data/api/codecs.js\":\"74b2f6ad34af434d\",\"/knowledge-medium/src/data/api/derivedData.js\":\"da07ce76a9391287\",\"/knowledge-medium/src/data/api/errors.js\":\"fdab8a9487018333\",\"/knowledge-medium/src/data/api/events.js\":\"fdfcbfa7fcd737c1\",\"/knowledge-medium/src/data/api/handle.js\":\"4e5c17dfeb7bf4b3\",\"/knowledge-medium/src/data/api/index.js\":\"525ab09cef8b062f\",\"/knowledge-medium/src/data/api/mutator.js\":\"7d397e260068613c\",\"/knowledge-medium/src/data/api/processor.js\":\"750f5ff4e5498b5c\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"7d69abf41ca6785f\",\"/knowledge-medium/src/data/api/query.js\":\"2cc1390c4858507d\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"3909ccdd3185d35e\",\"/knowledge-medium/src/data/api/schema.js\":\"4e5c17dfeb7bf4b3\",\"/knowledge-medium/src/data/api/tx.js\":\"4e5c17dfeb7bf4b3\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"5e86a7a8a2abdf5c\",\"/knowledge-medium/src/data/api/user.js\":\"08b3e9e4e0c9f4eb\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"92fdea637fdefc24\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"ae644352ca30e7cc\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"d34fba1ca1a9fea4\",\"/knowledge-medium/src/data/block.js\":\"88f700535c116feb\",\"/knowledge-medium/src/data/blockCache.js\":\"e733c5052a8fad9d\",\"/knowledge-medium/src/data/blockId.js\":\"0a7fa89144917e3e\",\"/knowledge-medium/src/data/blockLiveness.js\":\"2c393ac27a6c99f9\",\"/knowledge-medium/src/data/blockMerge.js\":\"0280328fe9825c64\",\"/knowledge-medium/src/data/blockSchema.js\":\"5e2b13202a92817d\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"2eedfd5fb1bfaca0\",\"/knowledge-medium/src/data/blockTypes.js\":\"ac6f994844753a8f\",\"/knowledge-medium/src/data/childrenView.js\":\"aa6ad3a3b4e90ead\",\"/knowledge-medium/src/data/clientContext.js\":\"7b482935d21dbad9\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"85adfebebc533b22\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"c01983e82b5c6b91\",\"/knowledge-medium/src/data/derivedIds.js\":\"c9a5033af1715d99\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"afa478feb815e512\",\"/knowledge-medium/src/data/facetBridge.js\":\"2f47f940f3860a00\",\"/knowledge-medium/src/data/facets.js\":\"79e6bb8aae7369b6\",\"/knowledge-medium/src/data/globalState.js\":\"2a10a802761b664a\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"145370dfb50b2cc0\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"d93052f1c80f46d1\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"a902afac7db36b2b\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"0b9d8da0af2049c3\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"d3c8abe98b0470fc\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"fd06e5edf268d6cc\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"5f31e52f925108da\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"5de98e521dfc45d7\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"4d3570150dcf50f2\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"9dfac612da41223d\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"9bb84b41689d8961\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"dfd77393eaaa3360\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"1711ef5844a741c4\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"901898e240f71367\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"2606cb40100443a6\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"126a28d1805719a3\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"9ca4e9c129dbceca\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"509ff0849c0050a9\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"ff92b73a9ca902f5\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"5771f8c921fb4058\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"3f08f1aa13fbc329\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"6a980238947401a2\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"8714c9e2fa38c470\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"faa1aab3e42615ae\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"a18ad305a71e0711\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"7bec83fb57cff5b7\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"024cff6be96b3c29\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"a921639b211fe30d\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"7d6e8f1e923f64ac\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"d1753ebea40dcb04\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"fb67f9b0c9b49811\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"4277a0145d4569f4\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"e0005ad5207787cc\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"a4c834e6cffb7cc9\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"57a1b9b922b6bf8b\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"88a9e75a718517a2\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"1529177f5475b5d1\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"1cf3212d380967b4\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"67a2cfa38311744e\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"772ada37d26d62f8\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"f2b86ebfb1c53550\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"d19aecc7c57e9133\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"13ed1249c1eb6aa7\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"762bebd0712b4854\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"7902629daa8a2f6e\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"caac1bd8c1a556f6\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"79ee792892cec669\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"5bf0d1cc15a9ad2b\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"a41991fd7281e248\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"0eb6b2acd04fa382\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"5319c159e7e78cdb\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"b91e05c937abe74a\",\"/knowledge-medium/src/data/invalidation.js\":\"a966813f081df4fb\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"991af5f67aa7e784\",\"/knowledge-medium/src/data/kernelPage.js\":\"670dee9cda247c2d\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"0449ab0eec34e4e1\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"27a4896b6bd50fb1\",\"/knowledge-medium/src/data/localDbStorage.js\":\"698d0fc09d171e53\",\"/knowledge-medium/src/data/localDbVfs.js\":\"955b1084fbbc6831\",\"/knowledge-medium/src/data/localSchema.js\":\"6f72ff557a74b132\",\"/knowledge-medium/src/data/maintenance.js\":\"3e930cffbdfea083\",\"/knowledge-medium/src/data/mergeProperties.js\":\"a1765e969417fb6d\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"972c0d045916f478\",\"/knowledge-medium/src/data/migrationsPage.js\":\"c84855808c8e11b6\",\"/knowledge-medium/src/data/mutators.js\":\"f0ca8a175762af05\",\"/knowledge-medium/src/data/openEditorState.js\":\"f5c266aaccea9e21\",\"/knowledge-medium/src/data/orderKey.js\":\"396e7128860e851c\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"dafe64b30367ad61\",\"/knowledge-medium/src/data/outlineSurface.js\":\"5d4c362cf114a832\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"838e047b5fb25a38\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"38538e3e2de7aa0a\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"ffb2e5ebc16e6018\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"dfd1fd0b25e075d1\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"0c0492493f456c17\",\"/knowledge-medium/src/data/properties.js\":\"c56de216f73f15c8\",\"/knowledge-medium/src/data/propertiesPage.js\":\"912685e87c0abbef\",\"/knowledge-medium/src/data/propertyChildren.js\":\"5f8f08684fe23864\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"da93eceffdc77c68\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"d8e57279e6d2e707\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"c4815f7df9a8e157\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"58b61875a664b059\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"1fe514b906b77a18\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"6123bd694f1b5c57\",\"/knowledge-medium/src/data/propertySeeds.js\":\"19fafd14f294980d\",\"/knowledge-medium/src/data/recentsPage.js\":\"7030193152e86f61\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"f97ef3d4c62f4f11\",\"/knowledge-medium/src/data/referenceBlock.js\":\"b44d69217ae6e78c\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"e95b0d44b366be13\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"3bc416fc6582cf5c\",\"/knowledge-medium/src/data/repo.js\":\"63ce83bb283a1555\",\"/knowledge-medium/src/data/repoProvider.js\":\"49ad344146d6c4ba\",\"/knowledge-medium/src/data/rowProperty.js\":\"a0d566614db3012f\",\"/knowledge-medium/src/data/searchFilter.js\":\"ee1d8f5754ff4f4d\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"de00782f44f1fa67\",\"/knowledge-medium/src/data/stateBlocks.js\":\"201e61c770c79fdb\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"7bfcf47943fd1ecf\",\"/knowledge-medium/src/data/structuralInsert.js\":\"82331675e5e1c034\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"acd20d9bfcff59bd\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"c960c9da95776e56\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"3d28d702a47aeeb7\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"dfdf259e958ef77c\",\"/knowledge-medium/src/data/targets.js\":\"13c3f6dcc22614c3\",\"/knowledge-medium/src/data/typeColors.js\":\"958e64d18b2d9154\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"611cb1d11148576a\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"8f0edd60b620a0e0\",\"/knowledge-medium/src/data/typeExtraction.js\":\"5f611f5bcb6b3f6f\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"3ec158dce899a583\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"2b759fccec61ba03\",\"/knowledge-medium/src/data/typeSeeds.js\":\"947db513af514676\",\"/knowledge-medium/src/data/typeTagger.js\":\"9bcfc2ba71e68f17\",\"/knowledge-medium/src/data/typedRecords.js\":\"15ecc45fdfe4b02f\",\"/knowledge-medium/src/data/typesPage.js\":\"6c8f97fb0f7bd5a7\",\"/knowledge-medium/src/data/userPrefs.js\":\"8ebeb678cceaca11\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f8cba428d229ecb4\",\"/knowledge-medium/src/data/userTypesService.js\":\"3769300dc95f9dc6\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"6a60f353c7235bdb\",\"/knowledge-medium/src/data/visibleChildren.js\":\"c357813150eef931\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"5feacc0df243b626\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"6be1629e9d28ae46\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"e9e27853d95476d2\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"a0c8c09301f0e3f2\",\"/knowledge-medium/src/data/workspaces.js\":\"108d04b7381a25f4\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"fe5f0af3fb66abb2\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"6aae1b2b6a961021\",\"/knowledge-medium/src/editor/atTrigger.js\":\"4a4d0f80e57ec0a5\",\"/knowledge-medium/src/editor/autocomplete.js\":\"9cd740e7f0cb3948\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"b8fe21deff2ecf4f\",\"/knowledge-medium/src/editor/contentFlush.js\":\"52386b1bf781725d\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"7ccba29c3bfb34fc\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"b556738e314927bd\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"57102f2987ce9cc9\",\"/knowledge-medium/src/editor/insertImage.js\":\"7f6a0bc70bd193cd\",\"/knowledge-medium/src/editor/openReference.js\":\"d01a3c1c51c6fdfb\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"69ede7517317847e\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"f85a426289f99f07\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"5379904159ef4b8f\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"c64a8cba494f81a8\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"0fc79e6839e61b86\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"e1fd7155cf6b48c3\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"54ded4cc0e85a3c2\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"9f2076c8d9b46dbd\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"1362ab487c8d722b\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"5864f4e1d92102e5\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"6bfaed4265386fdb\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"9b6f2e11eccba7cc\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"c2a3f87ba6186883\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"b417d7e636c00361\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"d345c9e196a8e4b8\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"4dc35f0e53275e40\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"2f74f736a4524859\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"1a79f17b8404e506\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"b346dabc7649e374\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"085dc9bb5a4dc915\",\"/knowledge-medium/src/extensions/core.js\":\"1bd25abcb549cc06\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"47c288bce96958a9\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"cc174ed7b7e8dd32\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"06c14a6e432f5375\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"26fba13a1ff3796c\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"5c74a6cd9eb7f8f9\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"8304a5c75f3467ab\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"474ef725f088a0dd\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"8298ff4de85b60b8\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"b93d5a053e188acb\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a01262b4fb482c85\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"1fac1f62e65a2dfa\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"57c1b08130c9d178\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"6e2c32431a94bfb2\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"b727a37acb0f0604\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"6b506b85878e4cd2\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"cb7e839be2b5d593\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"2f8f7af5552da8cf\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"075b6921484a05a2\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"43fc366ffaf96cc7\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"d8265c44b8e7da33\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"87d42b921f26ddf6\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"9f2b5c78c1295371\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"81f347daf6924310\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"df6d1881f08919de\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"4970b8091dff4d63\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"c86256a5cefcd902\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"a1888afc671a9779\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"07823d32cf459a9a\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"b0b647a1e5d2d42c\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"740e52007c733292\",\"/knowledge-medium/src/facets/facet.js\":\"c2c3de9aa5a70200\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"da8b26b93520e47a\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"44a4a31a9e2d897f\",\"/knowledge-medium/src/facets/togglable.js\":\"3d93338becc5e163\",\"/knowledge-medium/src/facets/variantFacet.js\":\"355fb49b29bfe0fe\",\"/knowledge-medium/src/facets/verbFacet.js\":\"3ebaddb11311216c\",\"/knowledge-medium/src/hooks/block.js\":\"815d62052540a558\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"a29c8d55a2bb953f\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"dab4b7c0550e2db3\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"57d5a416c3b963ed\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"84b8300065f54b7a\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"9e205ab4728c95bd\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"97a4811721d35057\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"f04081b012f6daa5\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"a906d6f31dd4510d\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"7f5ffad911b699b8\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"ff6b6025fa3822be\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"fec9afee5f429031\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"33db5c70b1a7961a\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"88608a0ac7591467\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"9b41a09e875d6dd9\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"d7180cc2e147f239\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"08b750802b60d439\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"a85863e84f4dc3f3\",\"/knowledge-medium/src/lib/utils.js\":\"cde92ba419670a6b\",\"/knowledge-medium/src/main.js\":\"daf213e852e8eb6a\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"d8b3a877283f7d86\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"0d3ebbc1a1eb7e27\",\"/knowledge-medium/src/markdown/context.js\":\"d36fd588198f8a72\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"422588893b6c6f75\",\"/knowledge-medium/src/markdown/extensions.js\":\"68778dc9f257e3e3\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"a0a369220a1750ea\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"c454a2e8bce1c4f8\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"3d03542f33ee78f7\",\"/knowledge-medium/src/minimal-editor.js\":\"d64de0fa38a837f8\",\"/knowledge-medium/src/paste/armedCut.js\":\"a9ded597d34b7449\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"d4e59d8b15948138\",\"/knowledge-medium/src/paste/clipboard.js\":\"6ded93cc7b250d80\",\"/knowledge-medium/src/paste/decision.js\":\"0bda1843604cca83\",\"/knowledge-medium/src/paste/operations.js\":\"a854b2875bcada09\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"3cdbb70ba218b37c\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"d06019fe556ccac6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"53e90e12fba0cbae\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"221c29c115131bef\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"ce844fab3f271f7e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"acb0912d0fe3b3b9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"6bde9a63dc875150\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"f9ca4007f8747ddc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"566c8469db27ea52\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"966ace7ae4b69d49\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"2ccad780fd2d5326\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"47690ac273d07d15\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d91568457ddcd809\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"9c6708fdf5455e19\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"b7e76d56cb7ab837\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"466bf53d6b048b37\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"61acae3c42536b1c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"a7f62f158027dcb1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"0c542019b808597b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"124ac43f72462fd5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"f0253646c66e429b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"7fd0dea44c9aaa33\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"a3c56371347b8bce\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"74a3c111f0af98db\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"f08f4d125c2d5056\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"d030039abe16a0d0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"08ccd136c70f7f3c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"9e780d23b5d33dfa\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"091002d5d7aa2102\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"9036f3b17e0cafb1\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"1da6849da87b175a\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"3dfc72e396c2f0e4\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"806b3a6c5a17ef6c\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"74a46a3a32192a80\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"f635bc3f46959763\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"a2a90e9f74d74f21\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"caf2ea1a65a1addb\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"d6a69e68644c4063\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"f960a5acd02f7dc7\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"3ba79bb1a69e8ad2\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"5dab2115c0b0eeb5\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"474c18dcaebe5b33\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"af809abc07791fe2\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"77df0ff4f5aa899a\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"106f84e36c7c19ef\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"fbb1e24fc831e170\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"655285d5e10b9ee8\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"48d448f787baeb53\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"2fbadd3408e87084\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"2cb3a7f2405c13bd\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"6995949e03b9bfb5\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"897e3c418c2efa50\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"801792462aca841d\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"371455f42418b736\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"9696d170e3936e2a\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"7491a371e5c9aebf\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"c082eff0981fe702\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"2fbcd155b206c841\",\"/knowledge-medium/src/plugins/alias/index.js\":\"b893c09f027bca91\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"a870ddacf6ea4648\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"c1c6a37bc42a6837\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"eadafae4623367a7\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"d039358976024e68\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"6c70a0f166046420\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"006755b6ef4002f9\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"2566da84cb9d6461\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"1d08ddca731a2ede\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"11fdbb260cc40abd\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"028f37c0359ef4ae\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"635d5e79f21ee587\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"affd772efdb02530\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"3d413e2b9a7b2dae\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"14d7240450b16e54\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"8a41a396752b5704\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"c8c46c81a3d3933b\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"e10df38d49dbb6f5\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"1708a7b781549c1a\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"4c38a9490153accd\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"a3bfa973f9f5ff87\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"aee5894c4535e5c0\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"33f07128f9e2ae87\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"9ea243cf427a6c53\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"e1201a43238321c4\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"3bf85b0eab81660d\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"ac90a8937549edae\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"7619ab32e18ea125\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"b6371887cab3d66b\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"7774f9881dd16403\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"745fb247b746424d\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"e70365aea1c49e04\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"c8d2e6333d8b3740\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"3d0c9f5382ae0d69\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"d2f7696488a27ccc\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"e0c58f1aa5513839\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"e22bc3d63cf408ff\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"1b4eceec165ee194\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"6dbdfe5b3d9b818f\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"a2d0e451152173e1\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"7cca62d18bb1cdb5\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"ad81077957048a77\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"6246bcff0b7a2d28\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"6e2ce5c5bceaddec\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"8ee90e9648550a84\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"7d6f854ae793bf4a\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"b341f36d63e9d4e8\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"259f8c429c322b82\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"2c98f2618ce0683a\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"55e7c71de7c7bfec\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"e9c17c04dc29d841\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"5013028667d90949\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"3f1a00b93491ab53\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"39fefb4decb4b691\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"81aa0d81c21067c4\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"c03dc7031ebaf044\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"a9b628e9900cf40c\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"d219b78a5c603ec3\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"29d0917265728313\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"0217098bcd185c3d\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"fb499e704a3d23af\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"a4155fa282b49016\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"817b32f5b073d88d\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"efbdf7e2b0f2041d\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"0133fed36ea65fca\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"9abfbb0f77723a3c\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"27a675bd425b9996\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"9c21460b8c3d9c29\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"4fb86706593f5ea2\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"8b021d5256069131\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"080ad139bb206363\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"f08e4ddc39682f46\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"fb95cea42476387a\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"5cd601bb007691ed\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"45351e034a58111c\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"13c0daddc4146329\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"460574c926f3546b\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"a0647cdd73fa0abe\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"8766af318ad680c6\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"dcf9f76189cd57a2\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"9a8d80b2e0591921\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"073602ee8b0b0055\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"0357b2f76a1fdb8b\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"9a4325d9fdaba1ff\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"fc296c98c0daa101\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"fcf48f2a142c0a6b\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"4e1df15f2f19bd99\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"6afb717c22df4386\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"2034ff05535984c9\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"8c33bb05c671c5d2\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"d416a84a92aafcb8\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"5ef918602d0a271b\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"4f61c30a07fa3755\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"32dda9a36a34d119\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"a6eef32c674d8d8d\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"32ab9f4e983f75b9\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"f7f33adafe28f562\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"016ea79abfea7a68\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"5b2bc38e9bec2e42\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"a521374685528d86\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"2c816b1ee345b29f\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"78f8ebb4194e73ad\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"da0bc3dcd506bb8a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"9e161dbcaf4f38e1\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"dba0fe30c5407959\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"29d300c7afd1c60b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"fc9d3f468261c94a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"c7221dcbfc9ea3a9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"7667bf8f05725360\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"ec48512de0b368ce\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"2fb860de5a30520f\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"9f7ffa6f63ce1077\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"dc2da14736ca551d\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"261bcf714fb3216e\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"109d105a1578b25a\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"fd718f32888f96e5\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"bd6af1a8a627bc99\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"30d733acea0e6987\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"685e564f78e61978\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"d554579bcddb4c41\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"f3760f90ab9e853a\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"5f632d70919ca0ac\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"384b215c63b286b5\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"3fe6c9cbb080000e\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"c3d71a2219bf5225\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"2f86ff257e28e01e\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"bfee4eef36f9e1ef\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"7725ff18507d2316\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"416984dd66aa9dcd\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"ba1f427de3fad203\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"7fff6088e7b3e84a\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"0bf66fbc7d625e8d\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"b21bd9ec93b3a0b2\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"3c0f33503a852dcd\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"ee612169081ad525\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"48b955d46d9c8e9e\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"4e23cd7f9b014cc4\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"4b12f933f921c9c3\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"4c2a1c156ea17138\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"64eb6dac77971acc\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"cb38c58fa871f506\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"2371db469169321d\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"41cba05f65c44040\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5a59df523d00764f\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"dc752e9108dbbd96\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"5d3412d3c52a6fb5\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"88b14c522aac230f\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"55a1f74044f81f27\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"e6e942dae3f92351\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"7cc80f0a072b81c0\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"2f5f1cd18d2fc14f\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"b7b9e786e3656771\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"f40cc2227ee07904\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"9b6dc18c4f9ed34d\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"8b7e238ce803ea7e\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"8b07c48931423f4e\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"f0a9b6f56a1b6c74\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"fe9f283e8ef898bc\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"62ab443b36f8839a\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"e1dc62597557b0e9\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"8141cd52eb74b570\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"e188a1e19b51114e\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"6ff757784f8c0c6c\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"1786e5894f8b9a12\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"56525cc7a41fc8dc\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"6beee6964f84c19e\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"aef0397eeecac243\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"5d3729e897985b10\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"79d0cefae15fbae6\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"6bd73a13574fce3f\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"e39abd1939ca48e9\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"63c09a47798f4f7e\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"c29e5e262b297052\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"c2fbc6fe3442f97c\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"575a34a98b7b6bc9\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"290b16211f114465\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"295848ccfeb0ef4f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"d1d3356a5dfe5889\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"af29c3946fc7fcf1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"c49c9553115bebf2\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5c7413e2fb5bca7c\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"9351adc2df1bb6a7\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"b6f5fd1e2330b7f9\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"2962fe7ea5be773b\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"210e1cdaa0e8f811\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"8eac75282895154b\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"9c53d777a5d910c4\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"7e12a3fae2c2633a\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"74296f19d3bd488f\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"c3a376831cef0f15\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"813048dd524ef638\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"81f5d436791aab93\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"76338362daf8e192\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"646a32b16aa33fdf\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"49a24f4f44d91316\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"1d4de8f7257e5707\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"7dd4d4188efb70f7\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"25b0aee3271ad6f2\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"53b935387019868c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"c92ed9b34d4866cb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"f27d35853abbb49d\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"49fb7379a6deacf5\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"edb83d1c7f5dc130\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"a2e355b69c73b0f7\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"985d4e7c0ecb2a95\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"d049d29177d45e53\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"995924a2ea8a6358\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"4cf6d81e619311ad\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"962d581797c7f142\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"ee7390a9cfcf23cc\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"224984638a3a9e2e\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"885e2101f237bb7f\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"f0888561128deca5\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"75be1d00dd16cc2e\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"8345db6b77dc89e9\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"2fb266971e1534ca\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"ff90b1525e043d03\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"253e74832bf06a49\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"7306f9809f65400b\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"90dd93d649e0079e\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"2045d200183ef714\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"84f7ed721ad04641\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"4e4e424506167523\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"e2ed75480235a761\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"90a53c2c6f772733\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"3449c9d1712f9eec\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"2db31c552b6e328b\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"03a2f41c3ac578e8\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"97f5f17ad4ac6ec9\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"bb05372d48ff15ca\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"d0ca0baf22114761\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"c8ecc073fe4e8ce8\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"9271c5669e517be1\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"e5c3b68cc7e100ca\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"eda4166b1cdcdb7d\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"42baaa0467d61808\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"b74d80ea776f1665\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"6184133e356448fb\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"0bc54e0c8e691a0b\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"e1d61bbcc547ac6d\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"b707c956752acf90\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"993ced0403517872\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"4a6a027ebad2f162\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"34cbd4a5d335b544\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"637b78a6abc6703d\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"58266692c5129151\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"b8bc37de8f9bac43\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"7803f204c7fcc475\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"93574b72e644e9bd\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"9458b67db18b440d\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"5423ce1139ff41a6\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"2372593b0bb28808\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"be38ff3d2dc0bd5d\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"030e16ec30590b8c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"351c39185739f1dc\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"4e765cf94859744d\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"036717aedd4cd149\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"1c9434c7d55f8a0d\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"447e622876f61bc8\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"db6c2ff3a97f9ced\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"95011c98c6a29556\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"bed2c4dd150d2742\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"945891629f1a894c\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"7e9345025d927775\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"848b37d6c321b179\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"817a10fc9dda2b6f\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"91393020d35a50a1\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"40809c3ef5adf957\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"88955f1e51aec987\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"3a02a1e0db356908\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"c9fba7155a09e3e8\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"eba4ec808022961b\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"987d746ff241d6d2\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"1347e48824a9c129\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"ef585679371345e0\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"8c64ee103ed41486\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"c7d6de355e9cb3e8\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"f68f4816d8566370\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"4f3ee848f853ed50\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"74e43d1f90aa9f99\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"65cc1510bb0ba930\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"e8ea486d82468179\",\"/knowledge-medium/src/plugins/geo/index.js\":\"574605f0645c227e\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"31a8f1758f77a060\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"85d1640eb2ef1d01\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"400d6e3464e5dcbc\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"58d003f031fd91d0\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"ced2796ae1ed7ae8\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"2ee2474f56a95db9\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"603ebd061a929423\",\"/knowledge-medium/src/plugins/geo/query.js\":\"80543aedc2978c31\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"9f9d898d41626e0b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"7e460f2d5a6344fe\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"c87f0116863b935c\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"09c833d9f178049c\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"bd08b0e4ade24af2\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"0688a91f167adf2b\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"9439db2e79b50387\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"62a3e49b6c13d70e\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"064dd9567a501a08\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"f46b341fb7ca99ad\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"23857d06de5aeb0b\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"9f28df2f8db43659\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"8037b060d67c2853\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"b475ea41fb451022\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"c0606aaf760847da\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"6743410c2d863653\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"39fc503ec5dbc8e7\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"6e87305c892d0257\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"705cf2d532b7a4e8\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"d89d6b6a5d32de42\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"ee688cd4d51786a2\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"d2b3e84a0332cfc8\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"272eafaa216c7851\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"ea3741f653c45b6f\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"a9964617b24e4989\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"0cfc8fea74335bb1\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"3f8f24f45ee8c12b\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"c63c247c7b929688\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"4f39dd0a9c9296b9\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"f596717fecca53ec\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"704b24b50f7dddd9\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"d1b231b6dfdb8be1\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"d949aef830be8d4f\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"6504f14bfa29933e\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"11539150db37f072\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"2a635b9044720b68\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"970089450d598210\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"809654370c118c8f\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"6b5adc0b5c96a390\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"79c6d6eb462ab7f1\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"7988a61d8f29e794\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"9a94a609fccc4d05\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"df5dfb966ccf108d\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"b68d98b6688af662\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"5325abe17a55fc52\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"d4af199ada9b10cc\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"72eebf55890b0c42\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"d54d5f0a4b8796ff\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"be0047f8ab4a0a27\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"cbf4af71c16af1f2\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"67e2f5d96d0df103\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"a289b89fe53abd3b\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"92a115167652c639\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"d629ad366840cc49\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"99db694b6644e4ae\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"547624ceee34038f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"f7535f0dbba868c1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"c9b907ac785348f2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"19e7c5606cef1a3c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"395fb2cde3933f5b\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"cbb2e7248c1baa94\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a5b0e9a677ca6146\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"d9e5135d610455fd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"c5104a7b064c8801\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"3871a72c38362137\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"6f381b4c69e0a448\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"64c0cef6d6f40abb\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"11abee56a73721c0\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"6f5746e96c2048e7\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"77a4929b1e3b198a\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"7eba2f6e78558e15\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"938586af870dda61\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"3be434570505f9b1\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"86cbfe7cc41106a8\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"fdaec82bae774931\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"c7328e3fad6e067c\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"6e55b135aac4480d\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"214d0acb821bc302\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"f4fe172b5012b952\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"7db9d677cc3e0f76\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"dbd7fb13e9b0f0d6\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"6189033796af9c68\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"ce936c05812b2db0\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"84676637b7630d6f\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"18eb1af8e6993842\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"a9a2e9f9c61d3cd2\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"ab984dffb031fd7c\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"13a84e4c55f24482\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"3a4e03b65b7506a7\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"420e0ab5c43c4b6e\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"c9e469f84e65eb83\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"8b046e6efbc6a37e\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"99799d55bd018da0\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"ca135ff77e09671f\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"1c7eced7eee06075\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"4bc10d705fd04100\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"a45085f2c5ca419e\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"91b7bff80b1c865e\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"688eb1a9fee09413\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"85ed5dcd4026b856\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"c3e54251c89444ea\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"65aa4dfe7f06749b\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"d706427c3086dec3\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"71fe67f35438c6c8\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"b0db1e34562c0581\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"784c865b0e9b5bd7\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"28f9391c88d14355\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"e39d16eeaaa252a0\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"58268bd52bd3926c\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"c570576c6aa155b6\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"7fc2139eedc76916\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"05b906e573e12b91\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"1fb42155bf8ba613\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"d73791fa017d4fd2\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"a6a9253a6511b2d7\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"70491daea778ed3c\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"74d5a473ad93d448\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"927ea2995410eb97\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"4ef2a22016a15ef7\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"e28e9203d0d1acb1\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"3ff8d6303651d07a\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"6498019df7dd4dfe\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"b40d1cebd2e99d80\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"d06a0c85c527ad71\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"1bd6ff662d03b60c\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"09374228114a0a44\",\"/knowledge-medium/src/plugins/recents/index.js\":\"f30b43bd81c88435\",\"/knowledge-medium/src/plugins/recents/target.js\":\"e583abff47f3a697\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"c4e001ac90e7c289\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"597f99440e691e1d\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"1e36512547b07c04\",\"/knowledge-medium/src/plugins/references/index.js\":\"74529bbc98fd6348\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"c143a32c7dc1e854\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"c51998e34f3acdc4\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"da1a8cc08a568e24\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"b80aa50e05f80a17\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"34fda0f5a1859407\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"cb5936e29a70866a\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"76b02a53c39edf30\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"fe2d4b461e100fc9\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"4f23b47074a59fa4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"eac17f9d04f5d7d4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"45364bb69b1aa537\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"99f0f96a7d26a47d\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"bf521c6a5c3d50ea\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"8c58362131e7dac3\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"007267ae30cc7c5c\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"d49c953a8af11aae\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"00185b1ee34a54b4\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"ae3497e2a4e1f943\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"480d996f22cda2a1\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"997845e87bdad00c\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"6d24ae92d9df0136\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"a46084f03c53cc35\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"fb90fc7f71142393\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"4501a7e54d1bb37c\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"4e4639d81f18d79a\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"df66ffcb6457bc61\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"5dcaeae9d89c2e78\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"8b8eac55e4335c9f\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"63b3153f6b915c13\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"6dadae2f3193754c\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"bdda659e921684cd\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"a83ac7ffcee2b2a0\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"eb9520753ac10633\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"c1adb051f9a83dd8\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"5367173464566fc8\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"44eb62f78b815d48\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"b89e4430dcb31435\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"cc59e32b472842bb\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"0ef6cc094afa3495\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"0ff1d7451ed27528\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"38aceb36871c78ec\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"ee096bbe5719f8da\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"82fa4323c29b307d\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"a640174572c3cd44\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"9f8568b4e3ac3c76\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"2562515c82755e6b\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"15145c2f5a3d9846\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"b8495c15f292b343\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"f5a1634f9dffb198\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"e081f4495849512e\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"356ebbdac08115f1\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"faee605d2bbfec51\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"f73e4f394cb42cee\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"cc32195531adcab1\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"adf410172a12a7a0\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"7b6dfc0c3ab8ff66\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"98aa630eb597d4e2\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"f08a0268d24a520f\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"e469dd3290c566b4\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3f18b4ab654c1a3b\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"d8db7b9476fc7e00\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"98e96115e0d3d906\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"986c97e4fa096674\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"b643675a088cb187\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"86b93218e5dbd63f\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"232d6a7f0990e10b\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"f2dd50def555ef2a\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"908783740707350b\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"c5d82837b19c90a8\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c2d90606b9dbe4bf\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4086c401611f7621\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"2f63491d7228a08f\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"a608c838f06b8098\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"a63c507375c52e06\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"5b5c34d61010323e\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"3dd5e1ee9f41f154\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"0f553f6c7e1b7f2b\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"69e8e6ecee222fc0\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"cc6dbc73cdafef78\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"56ff4ed93fa9df02\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"f3505dc4303d0ec7\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"123ba1fa1b76ab54\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"2ae4370a24a2da68\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"754e75a980ba1660\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"d9eb6a42f46a8757\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"6cd17626a709c64f\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"d910750fe70f26c8\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"6b7257505e666156\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"e60f7a7e4b4f01cd\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"6f837806106ef2e0\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"b5989ae29d0a57e5\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"4f30180ee541863e\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"d7c3482a7a57b958\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"d84d065cfec3deb9\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"23e0feba20d443a4\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"bd7f11a46a24ec3a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d20eb8d25218524f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"0a1afd516d6675f4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"2aa7f09cf711e85d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"a3d6f0171def9468\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"9b24a121cc25f944\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"2ba10b34f29e35c4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"8aa136c3413353bc\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"91f2e9e4403e8670\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"4579df20d4983963\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"85b259138f4113ce\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"018eca362d7fe0b0\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"e2aef8aae88c497a\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"0ab430524e18d538\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"58923ba773df1d59\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"ba2852924d03e1b1\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"9e229eaaa4aed414\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"b8b6bbd65d5207ca\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"089e35583b5d12db\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"71e8f367cbc7c3a1\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"ee943e6bb68d4336\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"5c49b2168a9d1503\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"7370058b8c556a34\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"129f71f828a7631e\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"36dc19c00799b642\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"a5be5ae2a679e592\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"2c7f5d3a553404d5\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"12df4758841a6eaa\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"1316b141dfb5e5c5\",\"/knowledge-medium/src/plugins/tables/index.js\":\"b0dbd06748ce7487\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"c358b2f859bafd97\",\"/knowledge-medium/src/plugins/tables/model.js\":\"831f7bd452ecaf2f\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"14ccdec17725f946\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"d24d4ea7ad5a736e\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"7d6d75ed77d28015\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"13a7c19fcf70e1f6\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"c0caa46b7470258d\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"12db1a228c7229e2\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"57d7eb23302ee261\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"53e61bd7f8a434aa\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"b1a745a39ef7c770\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"0473b023cc837482\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"4a49e09ecd34b69f\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"ac5b2b10c7cd4348\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"4fecf5185fcc00ef\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"f2224a8685af0c8d\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"714a2df5291f8dd3\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"4765a7b13e8423c6\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"eaa84bb6d6694f62\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"8bae0c70d35ca135\",\"/knowledge-medium/src/plugins/todo/index.js\":\"cea5158f1a02caa7\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"70d0cce5475181a1\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"237af25719fa05e7\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"1de931927c8697b4\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"aeb4fc53b3cd100b\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"e1e853940ad7b97e\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"c776ea57a303642c\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"bd482c56d4370ae2\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"65b487f35ccd951c\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"4e66a6d5a5e4273c\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"540221a645429b63\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"6b4fcf66cd99e91b\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"bb1b2712ac8b42e5\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"2d53d792013e932a\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"b7bb931d268af3b0\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"82987558ff2e349a\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"80c0e60804a47c99\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"d584a7c6c7fd6730\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"c6cd4f1c600c6931\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"7904eb63619fdf00\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"d79b6bd99f310537\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"79978ee91c4f0c83\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"53885d2517c37e60\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"a399842927d84c43\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"0494e2131f8eacc0\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"b0f5cf5cf413941c\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"489dcdf9a6872618\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"fc3fb186296b13ed\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"d8179259ef368824\",\"/knowledge-medium/src/registerServiceWorker.js\":\"707aacedea3d799c\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"3f837bdb5e74fe15\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"d9449407d22c0daa\",\"/knowledge-medium/src/services/authStorage.js\":\"f16e9e6b84c7e021\",\"/knowledge-medium/src/services/powersync.js\":\"64435ab0e77c3ba9\",\"/knowledge-medium/src/services/supabase.js\":\"564dd52e2ec8a675\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"3a02ac57242f90de\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"f043e4c407e979f8\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"aa90926d204bc450\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"6dcc9e93aed6dfc8\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"d3ddd310d5e8620a\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"85f9e2ce2004adf8\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"1394fbabf6f5a9aa\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"9dbe1b06ac4dc5d0\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"04eb5d7c58e69786\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"55ad9b274a114616\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"01917728fb5633c9\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"5456b7edd169cffa\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"80bae2c4beb35511\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"917a166ed5856bf2\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"91c0610ac114803f\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"86c68e26244a4088\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"d292027b7bfa2b3e\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"54f319281e52a58a\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"f205318a5f82c74f\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"29b280a489e8e86a\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"f0bc81de6e4026eb\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"a8aa3154e8311f26\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6921a87e3aca1aea\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"5ffdb7eb022f0727\",\"/knowledge-medium/src/shortcuts/types.js\":\"5af76939295d4027\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"b87487b5816d003e\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"1d201583f07674f8\",\"/knowledge-medium/src/shortcuts/utils.js\":\"e3fa8934df76b967\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"713a10e549e717c3\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"7d05ca8b6f274d47\",\"/knowledge-medium/src/sync/byteTransform.js\":\"3cce70e6c11c0e48\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"03c75c6fce721459\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"7e51ed735590fb15\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"1804ab3afdd86adb\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"2fd9c3aaa16582d8\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"def866ab6c3c53f5\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"0fc6a23c75cb1b84\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"8d72296c49659b93\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"12dd05fc9bf5f4cd\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"3c5604168f45fd5c\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"953bba05ead08115\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"ba15dfb8faca6c36\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"bf13368efe325aa2\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"9c6dde88b5a70a95\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"d190f1b7da5ab46b\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"abb61027a47074cb\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"58e8c61e05064a2a\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"0e380d11560eca00\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"3283d530e7576790\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"cffb404cdac95d21\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"2505194e395eae48\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"cc1b45dfcb777f89\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"2a0fddc7e4f64fd6\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"543df0586e4a1463\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"4b3ef36c2f45cc33\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"3afda3cb13928fd1\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"946398c0119b878e\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"afca1ec28ff3d50d\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"08c094f1631a6be0\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"3e706e7a9d67732f\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"3b6fca89113ddee6\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"3cd98d5c7f62af17\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"5192bb9a496c9d49\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"cc70064151914d21\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"58ed63dccfc92cd3\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"b44300460cd5d872\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"cc61e751d66d67a2\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ffd28f0ab6736490\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"4480d097ab41b614\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"42ca1b093ce57e6a\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"cb6e1fa3e4305d70\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"20f3e0f12bb058a6\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"c958497ce1d2a4ca\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"7bcab67ce4ba935a\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"2e61ec76c763f5d2\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"49cf5fc4634d8a9b\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"20236185add43d80\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"9e063fa07e6ece6c\",\"/knowledge-medium/src/sync/transform.js\":\"19185ef5fc54aaae\",\"/knowledge-medium/src/themeBootDefaults.js\":\"5544cdfa0d5408aa\",\"/knowledge-medium/src/types.js\":\"cb0c6b8173f2123c\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"b57305a45ee79941\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"8aee2456e55c0741\",\"/knowledge-medium/src/utils/array.js\":\"7bfb55efd7a6b774\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"e2d7dfb347f1cc62\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"a6e1294a88d1a0b4\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"2c91a8ba9c002774\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"8515328b5a22b00b\",\"/knowledge-medium/src/utils/callbackSet.js\":\"b036bd513ba487ab\",\"/knowledge-medium/src/utils/clientId.js\":\"41b9aa5dc2372455\",\"/knowledge-medium/src/utils/codemirror.js\":\"c2b1d0a4ca8f15ae\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"78c505088e81a99b\",\"/knowledge-medium/src/utils/copy.js\":\"77a143c32bbd9524\",\"/knowledge-medium/src/utils/crc32.js\":\"034548ed315b2070\",\"/knowledge-medium/src/utils/dailyPage.js\":\"ce0596438e29333f\",\"/knowledge-medium/src/utils/dbForensics.js\":\"899dca65ccb9ecc8\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"a6483f32b4f07d5b\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"d078d0e7058d693b\",\"/knowledge-medium/src/utils/dialogs.js\":\"cd77486897378149\",\"/knowledge-medium/src/utils/dom.js\":\"54e374f380c0218b\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"9bfb20b1a1c7c166\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"f3d710b9672ae044\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"09c49fb4f2ac4f25\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"017392459488e3c8\",\"/knowledge-medium/src/utils/flipSlide.js\":\"2643f2cf25852617\",\"/knowledge-medium/src/utils/fnv1a.js\":\"faf7fda297d4cc0f\",\"/knowledge-medium/src/utils/formatBytes.js\":\"f709318f43ba7cfa\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"2cdc7982e174313e\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"b893c8bb776efb61\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"ea57896c2bb26fb5\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"776107a374c2f381\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"f3ce153901fde41f\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"910e4c86de7f2791\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"b97ff1a5f967509f\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"1f093f45cf7b3308\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"108c1928f0b97df0\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"c83203a5a31aaa1c\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"515728530cbbda0b\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"972e346d643bb6e9\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"66b0f278dd3a7b0d\",\"/knowledge-medium/src/utils/markdownParser.js\":\"9a23f976cb3520d5\",\"/knowledge-medium/src/utils/memoize.js\":\"88d7bf7ffa9d7673\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"227dd3d3393dac7a\",\"/knowledge-medium/src/utils/nameList.js\":\"67e6f05bd4ab32c3\",\"/knowledge-medium/src/utils/navigation.js\":\"a15ad7eb0d56c176\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"213881b943d1a0d0\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"c50b71a55a02efb6\",\"/knowledge-medium/src/utils/panelClearance.js\":\"75476db94b272743\",\"/knowledge-medium/src/utils/panelHistory.js\":\"6d2274a908ae6547\",\"/knowledge-medium/src/utils/panelLanes.js\":\"7cfad4e931f135e6\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"835382d94102a13c\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"5f67729e00db5c91\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"78dff75785efb489\",\"/knowledge-medium/src/utils/platform.js\":\"351a5161a2acc0b3\",\"/knowledge-medium/src/utils/pluralize.js\":\"6a452bd209b77e01\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"3ea02ea079e68c07\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"45d55e3d3238175b\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"79f87e04ca77a3b5\",\"/knowledge-medium/src/utils/react.js\":\"97c2433cf431a579\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"aa28a8ff24ee59fd\",\"/knowledge-medium/src/utils/relativeDate.js\":\"e7a5e6c44bacb2f0\",\"/knowledge-medium/src/utils/relativeTime.js\":\"a553b51e803094bc\",\"/knowledge-medium/src/utils/renderScope.js\":\"5ca590bb54f5e615\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"8d7298ccb65dc054\",\"/knowledge-medium/src/utils/routing.js\":\"e9a6f357c6067b95\",\"/knowledge-medium/src/utils/safeMode.js\":\"b9d108d6beb9f33e\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"de6e06a74d512009\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"55362716afd047ee\",\"/knowledge-medium/src/utils/selection.js\":\"c07e9bc924244e88\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"2a96914d8c18a785\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"e50c41125c2b6e0d\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"4909a87f44fbd468\",\"/knowledge-medium/src/utils/state.js\":\"aacf04873a8257b6\",\"/knowledge-medium/src/utils/string.js\":\"a32fa6e6fc5c8e72\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"9c7ab822daa02747\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"64d96dc19da360f8\",\"/knowledge-medium/src/utils/toast.js\":\"aa9300a0c8945bda\",\"/knowledge-medium/src/utils/toggleStore.js\":\"6dc2688df943f896\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"0e1ab2ea45ca13e0\",\"/knowledge-medium/src/utils/userActivity.js\":\"41cf15bbb60a99af\",\"/knowledge-medium/src/utils/viewTransition.js\":\"769957671569e339\",\"/knowledge-medium/src/utils/viewport.js\":\"3249c12d36daf00e\",\"/knowledge-medium/src/utils/webLock.js\":\"360dcca28fcad349\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"e29c854a781d5aa1\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"5c7ff9233de4316c\",\"/knowledge-medium/src/utils/zipArchive.js\":\"149e7a0713320ad3\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"ed170093e585f9a7\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"fb5ba85dc0fb0221\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"67c4823d81412f2b\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"f3413958aa757e40\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"c2dc4a7f77690005\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"d9db198957931014\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"624629b4675073f7\",\"/knowledge-medium/src/vendor/react-dom.js\":\"40cbb8f2458508d9\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"f207503c06901a99\",\"/knowledge-medium/src/vendor/react.js\":\"d7f9fb81ebc5203d\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

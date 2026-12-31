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
		buildId: "5350150de632-ba96d6b5",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"7ce3f1d99884407b\",\"/knowledge-medium/index.html\":\"7ce3f1d99884407b\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-wy9SmYEb.js\":\"a89df6d3ed7796c2\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"b8bfa0fe876d8930\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-D-d4Ycaw.js\":\"88f45f5e24400246\",\"/knowledge-medium/chunks/FacadeVFS-2V5JMfJz.js\":\"a9b9249b0634873e\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-vg84KI6g.js\":\"f1d1f87454f21892\",\"/knowledge-medium/chunks/MemoryVFS-D6IsrAtk.js\":\"be4655e113953eaa\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-SHrQ_QSi.js\":\"d7fbda632b7176ee\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CTwlX0SM.js\":\"e9192f8eb2f2f2fd\",\"/knowledge-medium/chunks/Preview-CsafG5Fs.js\":\"f8c4b92165d03579\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DHCYzEEM.js\":\"2865374d62ee5bcd\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DYtCfu4E.js\":\"935f83b590744318\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-_cJyMSDV.js\":\"432b689cb28939a0\",\"/knowledge-medium/chunks/freezeExtensionImports-Dgw8W05X.js\":\"b8db65a5dba8ba6a\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-2v_h4p5x.js\":\"e326e83231996293\",\"/knowledge-medium/chunks/react-BMxg3N6q.js\":\"e17425361a3d2ba7\",\"/knowledge-medium/chunks/react-CVcVFf0B.js\":\"5c61949713d373ed\",\"/knowledge-medium/chunks/react-ChOzjxl_.js\":\"bd942e1bdfddbea7\",\"/knowledge-medium/chunks/react-D24NDGmC.js\":\"edebd4db3234b80e\",\"/knowledge-medium/chunks/react-DtiH4yRV.js\":\"a3cf01a7545404f1\",\"/knowledge-medium/chunks/react-Duc2MKXP.js\":\"ce362997a6df54dd\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DBEp9bru.js\":\"f084838af6d1d392\",\"/knowledge-medium/chunks/react-dom-server.browser.production-DzQqzvix.js\":\"d5a257e20091ae48\",\"/knowledge-medium/chunks/react-dom-server.edge.production-COzHiIPu.js\":\"7ffb412a60d3104a\",\"/knowledge-medium/chunks/react-eA_c6WQi.js\":\"3dd0248bf306d2cf\",\"/knowledge-medium/chunks/server.browser-DvUeDx8r.js\":\"22d0860c4767bfda\",\"/knowledge-medium/chunks/textarea-Dvh23Zgq.js\":\"8ba3d9c3df3cf75b\",\"/knowledge-medium/chunks/ui-CBozhA64.js\":\"47a06fcb0d2fab55\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"4e82f53cfc288f22\",\"/knowledge-medium/src/appUpdate.js\":\"8ff965cec7e2ba3b\",\"/knowledge-medium/src/appVersion.js\":\"2b49d39405180843\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"921ec9119af64b92\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"ad205c082c6385ad\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"a364daafcaf5969b\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"539441ce01af0d0a\",\"/knowledge-medium/src/components/BlockComponent.js\":\"e4ee11104f8a9218\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"4749400aa154e13b\",\"/knowledge-medium/src/components/BlockEditor.js\":\"3b7b19e146cc6a3d\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"bfbc4a8be0dda01a\",\"/knowledge-medium/src/components/BlockProperties.js\":\"e477c1dfb438f682\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"3f76da6581ff75ad\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"405014d05fe91c92\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"a8839608c5872ebc\",\"/knowledge-medium/src/components/DividerHandle.js\":\"ea537e439c19fd70\",\"/knowledge-medium/src/components/DraftEditor.js\":\"0cf4c31c247c1e01\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"f99766915278848e\",\"/knowledge-medium/src/components/GutterPill.js\":\"633cbf11d7d53079\",\"/knowledge-medium/src/components/Header.js\":\"8d7180ba7f811b66\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"eeaa130c6b28da0f\",\"/knowledge-medium/src/components/Login.js\":\"b170371f160029e8\",\"/knowledge-medium/src/components/SourceReview.js\":\"b6f5f6aa976c2779\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"60eee5ed4e93033f\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"c370048f11657c71\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"f6822523b42b224f\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"6b4b9a250839a275\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"204d3cd299f68ae3\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"dc71b67dc6408e40\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"4604221a971fe6e3\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"a98927643aa5a5aa\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"cc62717098b457ec\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"832f8da29b7db7fe\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"ab009cbf39d46c73\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"bac490319077cad9\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"4d7b150714ab36b5\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"72fd6cf287e8fed9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"210a6893be86aadf\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"dc984a6869f83d20\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"974d519cbf299696\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"0da552b73d95d9dc\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"0b211af4cc6f2748\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"d799f5be8ff6f017\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"f6aec65403806a21\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"1c5f70363062b8b8\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"ba330f63ec94f428\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"7fd5858109a36679\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"4cf1185c8eb753cf\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"f7c6e12346dc30fd\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"4d43229363b2f1ef\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"759262f3998f2906\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"fb51988deb6f3429\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"0eac75ba10edd058\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"222ba45e775fa93f\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"05ed35fa2a42a20a\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"d98b3782f148ee55\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"e496c98c342b24dc\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"a9e717cfd6f3d5c7\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"d2388c0870ca5f91\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"1f538dcc2944b7dc\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"382854cdcdc4289c\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"4b123959f7f81b71\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"18b320aa1cfd66cc\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"2b4ac8cd61c339a0\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"9870bb82165327af\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"cc63ba5dc19d1131\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"d07bd2b953a6e1a2\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"3ff1e4f1d9b1e7f7\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"78898a496bfde41a\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"7e089457e2c66e45\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"3dc9b70f34d4609a\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"4bf14e2918e4a5ad\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"f24ff3ce031fbcc6\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"15c02acca80fb594\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"da3d0cd1cc0b9ca4\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"bbd7c10ae59327be\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"0a6e37b5684f22da\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"cd3e7d3b122e2cae\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"79f71e83161fdf99\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"b2afa755be394356\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"203f60feadfb4136\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"6eb760ac6cab3369\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"4957aaaf82814ca9\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"11526f21befb1c93\",\"/knowledge-medium/src/components/ui/button.js\":\"6c7f9136abf396cc\",\"/knowledge-medium/src/components/ui/card.js\":\"c95b5c1f4d0c72a5\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"2e96b0e98c6c8b9f\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"b2687e9d52dea8f3\",\"/knowledge-medium/src/components/ui/command.js\":\"f9dab7337dfae6df\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"388c16609a08c037\",\"/knowledge-medium/src/components/ui/dialog.js\":\"c8b4f8406bf4613c\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"0dff53158ad7386c\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"905a235a71a98626\",\"/knowledge-medium/src/components/ui/index.js\":\"847aa1cea05ac10c\",\"/knowledge-medium/src/components/ui/input.js\":\"6b0c5036cf2591f8\",\"/knowledge-medium/src/components/ui/kbd.js\":\"40e6bdd31fc0e2a5\",\"/knowledge-medium/src/components/ui/label.js\":\"5738da605470a92b\",\"/knowledge-medium/src/components/ui/textarea.js\":\"7309f3556ecf8cf7\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"e0fd2c7ab61b8dc8\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"e406b4957bbcd8e9\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"5d8cc55c18e655d6\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"062a0c59a869c24e\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"88734c554e640560\",\"/knowledge-medium/src/components/util/error.js\":\"deb8ad05acea9c64\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"70b223d80c42e7f2\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"cfa42b0b26b13229\",\"/knowledge-medium/src/components/util/suspense.js\":\"369da0d03be36a36\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"6a731a6bca154600\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"070b9abbed4cd19f\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"0b3f8229aa425e9f\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"19a6312f371388f5\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"a3540d49340fa1f5\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"c509e516a29daab7\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"e4cb0e24d47772ff\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"6b55b5fc89d87a7c\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"8887863b989b9b33\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"4495e3545c551835\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"05fe9b94fbb5360e\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"56e83559d261a29b\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"9a22ad1515864545\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"90212ec0e775ed07\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"558feeb949c40475\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"0070109e59f94f6a\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"9b4c505b49ec2503\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"8cf75a0d001ecadc\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"2bbc841faf15f208\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"facccd8577371a4f\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"f21b939e342b12b2\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"808af295f67c3907\",\"/knowledge-medium/src/context/block.js\":\"6e0d99bb1dfbaad9\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"dbe49de76c330db3\",\"/knowledge-medium/src/context/panelControls.js\":\"4d162818065d7529\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"e923a726715d3c0c\",\"/knowledge-medium/src/context/repo.js\":\"b89769c955ac657d\",\"/knowledge-medium/src/data/aliasClaim.js\":\"e9f61c632b1762c4\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"62b96b9b8792a271\",\"/knowledge-medium/src/data/api/blockData.js\":\"24ca61a45e8e56f6\",\"/knowledge-medium/src/data/api/blockType.js\":\"9d4e4056e8f9140a\",\"/knowledge-medium/src/data/api/changeScope.js\":\"d7cc658bc1443d47\",\"/knowledge-medium/src/data/api/codecs.js\":\"a0deefd62506509f\",\"/knowledge-medium/src/data/api/derivedData.js\":\"458f369d52bde51f\",\"/knowledge-medium/src/data/api/errors.js\":\"e22747e49fad10b2\",\"/knowledge-medium/src/data/api/events.js\":\"d1e0b54f97cc243f\",\"/knowledge-medium/src/data/api/handle.js\":\"b0595206f05e1080\",\"/knowledge-medium/src/data/api/index.js\":\"5a334475f3f33ed9\",\"/knowledge-medium/src/data/api/mutator.js\":\"c868164aad9b6893\",\"/knowledge-medium/src/data/api/processor.js\":\"aee147b8f652d744\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"245e05684c2c4dff\",\"/knowledge-medium/src/data/api/query.js\":\"24f48e89d76947ba\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"f85e6e814990fecb\",\"/knowledge-medium/src/data/api/schema.js\":\"b0595206f05e1080\",\"/knowledge-medium/src/data/api/tx.js\":\"b0595206f05e1080\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"0f24dea1a25ce4cf\",\"/knowledge-medium/src/data/api/user.js\":\"ae80a05d788de4d7\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"ce0f43082a368750\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"fbf16d5341002553\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"80a16f5c5ce1f4bd\",\"/knowledge-medium/src/data/block.js\":\"aecb1c7bd00211d6\",\"/knowledge-medium/src/data/blockCache.js\":\"24efc458ebae2f6b\",\"/knowledge-medium/src/data/blockId.js\":\"4b231c0eda0b3c96\",\"/knowledge-medium/src/data/blockLiveness.js\":\"4f452c6342d42ae6\",\"/knowledge-medium/src/data/blockMerge.js\":\"716a102cad74019e\",\"/knowledge-medium/src/data/blockSchema.js\":\"2fe2a2b22fd99b70\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"71d6170d62303952\",\"/knowledge-medium/src/data/blockTypes.js\":\"2898c0b9bd0b434a\",\"/knowledge-medium/src/data/childrenView.js\":\"5e6436fe2b5a91fb\",\"/knowledge-medium/src/data/clientContext.js\":\"123661b612fb2cd0\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"2ee42467f015fa5c\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"246ce623a5bab6fe\",\"/knowledge-medium/src/data/derivedIds.js\":\"3755fb9268b5950f\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"e8e6018575f2e3f6\",\"/knowledge-medium/src/data/facetBridge.js\":\"e9cdae3bcbcb6773\",\"/knowledge-medium/src/data/facets.js\":\"d5701c0eb32bd785\",\"/knowledge-medium/src/data/globalState.js\":\"30e57e7e9d890edc\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"2d8c208aaf99dd32\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"53f22db538343527\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"1471aafe0a61e572\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"ef2c05c7afcb02b0\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"4d062ec1cf7ac2a5\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"bb5b3fcb6ad82800\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"8c57e53956992a3e\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"c190e1d710ee2b81\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"2814adc5542658d3\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"705b503125168200\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"25bfa144aa36a663\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"3db2a883d7734e28\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"12b6fcb6fe35c887\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"bf913f97398a8a67\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"379fd26b0b940bf0\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"1d61cc968030aafe\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"c7b62944f8a95dc4\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"cd3ed848c62ebc17\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"cc1a254f1396663f\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"bc80823a133f61bd\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"d6d932a1d1ef5fbc\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"fb23a5d5067e237e\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"5f07198e65d0c57f\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"aebf1340fadbc652\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"778f724c4942a02c\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"53b6704f388f3d5c\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"e9f26e06b414237b\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"1e6234c681dbb929\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"adb450ebd50cf19d\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"0775a8e4f434244e\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"fb989ce21e1d4996\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"b62f14afaf383ce2\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"62a82823347398ba\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"2325c54cdf9899b2\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"65c792890c49dcfc\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"ede442c7b57e5f4d\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"fa1c0b73f32d3822\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"db067e2550cfc170\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"8992f7d9a3c93bd5\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"811ee2c5153a0533\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"76404b3ef63d5b5c\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"5260d97bc571b71a\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"9f22ffc4481eca81\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"aedf29a6cb89e3f5\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"d92434bf2de2373a\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"4ee0425cc6b842fc\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"b7d8620cd05219f6\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"f7bec8b96e581e4a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"ffa79fd8565e31d3\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"15dd6ec7769f3611\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"a3ef20224442c47a\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"dc95ce454436d5d7\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"b1207a4fe2a94cc8\",\"/knowledge-medium/src/data/invalidation.js\":\"695038cc80ea382b\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"e0226c3f3afb58e3\",\"/knowledge-medium/src/data/kernelPage.js\":\"48850c213aa397ef\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"198bd7a76ba7a89d\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"b2d18f49f225f39a\",\"/knowledge-medium/src/data/localDbStorage.js\":\"1f02d3da463c29c7\",\"/knowledge-medium/src/data/localDbVfs.js\":\"b1e5cfbd3e9f35a4\",\"/knowledge-medium/src/data/localSchema.js\":\"df72db3728f24134\",\"/knowledge-medium/src/data/maintenance.js\":\"19758907ec5091d8\",\"/knowledge-medium/src/data/mergeProperties.js\":\"0d90e79ec9032030\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"cb1eb932b276855c\",\"/knowledge-medium/src/data/migrationsPage.js\":\"e783bdb98a5c9e49\",\"/knowledge-medium/src/data/mutators.js\":\"57fa4ccdc4f44523\",\"/knowledge-medium/src/data/openEditorState.js\":\"bd86e3b7125a2f56\",\"/knowledge-medium/src/data/orderKey.js\":\"7351b4f6bda8fc25\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"c790923afcd5b994\",\"/knowledge-medium/src/data/outlineSurface.js\":\"1703f1c83d71ed6e\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"c38d21013128d902\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"cb729809ccaaf44e\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"4296d80f3f6ad8e2\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"cbc55728915ac136\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"48574a574e561a25\",\"/knowledge-medium/src/data/properties.js\":\"e1642851a6190943\",\"/knowledge-medium/src/data/propertiesPage.js\":\"0e67661e5d7b1aa0\",\"/knowledge-medium/src/data/propertyChildren.js\":\"c27f3ff7a13b5e96\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"aeab1132c7b01e5e\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"d27917eea56fe70e\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"373f7d742be6ea35\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"ad891e531e1de73d\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"3fa351697e456e87\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"d707af8197175b3f\",\"/knowledge-medium/src/data/propertySeeds.js\":\"c690a2bc665984b7\",\"/knowledge-medium/src/data/recentsPage.js\":\"7a1683e6b96757b9\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"36e5c260c7dcc887\",\"/knowledge-medium/src/data/referenceBlock.js\":\"c15bb7656f071bc0\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"e2b7fdc93cd2ed81\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"a33343843072a985\",\"/knowledge-medium/src/data/repo.js\":\"b569488a6f61af18\",\"/knowledge-medium/src/data/repoProvider.js\":\"9c07e2cc58792320\",\"/knowledge-medium/src/data/rowProperty.js\":\"8ef46b3798f18488\",\"/knowledge-medium/src/data/searchFilter.js\":\"c8e40103e00f84e8\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"a5e21fdb68959647\",\"/knowledge-medium/src/data/stateBlocks.js\":\"8428038aee04c7e1\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"f4009f3a560c46ef\",\"/knowledge-medium/src/data/structuralInsert.js\":\"9a43df1323199511\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"1279d02fc051b220\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"df8c4fc45d77e819\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"673fe1204389a1c1\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"854974768a356d47\",\"/knowledge-medium/src/data/targets.js\":\"58c70fa64313bdf2\",\"/knowledge-medium/src/data/typeColors.js\":\"3ac3e87efefc2b21\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"72f08ef990472d34\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"d8f069a50a63f732\",\"/knowledge-medium/src/data/typeExtraction.js\":\"91a1954e12b30930\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"62002a70383221c0\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"1757fc3d6b868d61\",\"/knowledge-medium/src/data/typeSeeds.js\":\"e5491bdbf5ce52eb\",\"/knowledge-medium/src/data/typeTagger.js\":\"d639bcdbed350603\",\"/knowledge-medium/src/data/typedRecords.js\":\"27a145416bd79661\",\"/knowledge-medium/src/data/typesPage.js\":\"393f24dc6c174d1c\",\"/knowledge-medium/src/data/userPrefs.js\":\"5a4f99278c66c28a\",\"/knowledge-medium/src/data/userSchemasService.js\":\"4035b2f8ed68c654\",\"/knowledge-medium/src/data/userTypesService.js\":\"9f9fb04b711568d4\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"68fc5852cf7e32bd\",\"/knowledge-medium/src/data/visibleChildren.js\":\"6b4abd2b92baab30\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"7057d11ab6d6c5dd\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"06b1113646eac593\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"1e270aefa473db96\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"1c29fcdab360e174\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"9f852aca2f333502\",\"/knowledge-medium/src/data/workspaces.js\":\"4007b4a72c145a58\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"a0295b3b11e77329\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"f54d30df75780f2d\",\"/knowledge-medium/src/editor/atTrigger.js\":\"18e84593eea97695\",\"/knowledge-medium/src/editor/autocomplete.js\":\"ddc448f5d489ccd3\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"dd91b8ca3c3008f3\",\"/knowledge-medium/src/editor/contentFlush.js\":\"db169d433d7452c4\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"af942cef7e9342d0\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"5231985ad1fd76aa\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"1e1d60263b1da19a\",\"/knowledge-medium/src/editor/insertImage.js\":\"609c969aa71afc9f\",\"/knowledge-medium/src/editor/openReference.js\":\"6c6d410cc6c8356d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"c6fae1002190cb6e\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"b287893a28a07028\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"ec55b0aae4ec1454\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"b670d80b87a7053e\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"7b38dd79c43bfcd6\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"564d08941e926914\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"c8a72c9139d2daa1\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"f4ae6c0a24fd4e00\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"45b77fc9659c53c1\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"cd629928cc641072\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"729803e491941c96\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"c99746cbbd33aef3\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"dd261481d256d3ab\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"2d5bb0dd9a92310e\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"0b1e7c0f374c935e\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"92cff1c454d11f57\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"07ea4f3d892c6dfc\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"151d5dc0c2ded87d\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"d667418669b6a238\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"215501de19da4ed2\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"ee258190256773b9\",\"/knowledge-medium/src/extensions/core.js\":\"48658e6957dbce91\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"4957226811c8c940\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"79f516dd5ab4383d\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"ea566039704d489a\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"08d096f28ff8a367\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"b0ca6f6ceaabbaf1\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"236fb33fc279e434\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"e30a981742dfacfd\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"89814cb9a2c92c6f\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"de92e51c6047af01\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"6cc16ca3b4ca6fbe\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"dbfe4e1d5c24fce9\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"003fadabce70a68b\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"1ae1d6b666f89158\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"de4bae8fc6ba8572\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"85c572997fa166d3\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"428b717779e0b144\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"562c4a18fa01186b\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"dd4e17f95e364a28\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"88d51b330a881d13\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"e75603a4396e8c51\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"e7e391844a01a67f\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"0889ef95f405ca54\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"2d6a6e9b594fbbde\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"2fc86d1af2499941\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"930c3c22b3b15c0a\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"086d761383f0b9d5\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"41a42b60cd859315\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"ffffa1b07c9920b3\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"76e41611526d60fb\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"f64fe9d14c772d00\",\"/knowledge-medium/src/facets/facet.js\":\"86566c0c9b9756f6\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"50a42aa213c4a925\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"1035e449e884c90e\",\"/knowledge-medium/src/facets/togglable.js\":\"23c39eacdb0bc3de\",\"/knowledge-medium/src/facets/variantFacet.js\":\"495e0ab32bc4306e\",\"/knowledge-medium/src/facets/verbFacet.js\":\"c1ed616ee57289f2\",\"/knowledge-medium/src/hooks/block.js\":\"8a5f5008f0b1e1a4\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"421d9dd7b30a4bee\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"8265fdebd11b0f7c\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"fe39fad9470c2589\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"baae4ea8b6d3ff18\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"4af401392e7adcad\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"3fc502185d7817c4\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"0021623773c8fef1\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"a480a1f15a7d71f4\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"6def900b1be79ac0\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"b0bd27673abc803c\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"5638140c94f057ef\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"4f805f298b187117\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"5db14c4dcf92241d\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"165cbcaf72614c41\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"2ae36176256dcdd4\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"e300e6764004f0e1\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"24353039d081dfcc\",\"/knowledge-medium/src/lib/utils.js\":\"f7a28733f4802a64\",\"/knowledge-medium/src/main.js\":\"e2b06115d67eb864\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"6d8b548c1fefdd1b\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"02acd465bf72538d\",\"/knowledge-medium/src/markdown/context.js\":\"41789870ab482911\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"e343acd0fb34d4b2\",\"/knowledge-medium/src/markdown/extensions.js\":\"703e905c5c363b9d\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"692973e9dee1c491\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"e85787bff02aebbb\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"14db020d4b1ded76\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"9ae0d931ada7bb74\",\"/knowledge-medium/src/minimal-editor.js\":\"d5269485d99a6438\",\"/knowledge-medium/src/paste/armedCut.js\":\"c9cb704997ed8d8d\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"1dce9286b3493d76\",\"/knowledge-medium/src/paste/clipboard.js\":\"e5db04510eaeed8a\",\"/knowledge-medium/src/paste/decision.js\":\"cec18d7876141c9d\",\"/knowledge-medium/src/paste/operations.js\":\"efd6d7d3e8e1ec52\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"064534abec522df7\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"a07affcfcfce4018\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"5b53617718d9e630\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"2f3d4ad53150be26\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"04c04849c709702d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"d893de4a17eaa6b0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"2d23f5320e9c1889\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"41054b3ee817ea7d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"30da363a53dfde07\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"bded1b2680cfc9f4\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"0ac62fc3c46fe8e2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"d613670390e75994\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"52892e995d397eb1\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"820565a66b73d60d\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"72dfff4eb18f0b03\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"a5d6a9c48007c1db\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"148ae1ccd9be3ad4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"8c6010da474e8cc2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"2d1715486f71e347\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"7579aae95b7d089d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"7f94c3172b0f32c7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"16a413aca9b66cd9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"533bd87a009a443d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"854b88f81fe8536e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"9e8a950360e3b6c1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"4c3caa366bd13d51\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"51bf73e1ca4056e8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"fcd3a9969dbe4ca3\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"b1ab7f56176377c8\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"2eabe824ee345e31\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"69529bbbd70002d5\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"eece4ed770581790\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"f89af16f9edca8ca\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"c2c55791de619a50\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"c5e232a2cf0627f7\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"19bbdd1e9a7e8c90\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"b77587e5c60ae6e8\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"ce5d091f36413659\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"c56c14f83c27c14d\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"0c1eaf5087003e66\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"95ab9affa2751114\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"569a0bd965ea3103\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"51d590d15fb65cf7\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"2be081fae88d1824\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"7d4ee6fe42fef4e4\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"04e803d1e7ad03de\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"fc8c69f79a12eead\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"fd077fb9761e0680\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"2b07f9b1415bbeaf\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"5243fa8f0a854066\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"273aadccd42711a4\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"c4068cec268b736c\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"c382440ff19c1990\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"f54bc808c53da37f\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"9964460bc0996481\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"040cbc31c5f349d0\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"8741641012fb3dd1\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"46a6337ab93fd15d\",\"/knowledge-medium/src/plugins/alias/index.js\":\"ee5f13c89086678b\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"72bb1a4974ab32c4\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"0511c5061ac5a299\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"99f0c009c5723909\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"03c8a527e3470616\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"5ad65474baa7e1e7\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"25b40aa30197e9be\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"5ab714d5c36552b8\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"9e3c1c6e8d567365\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"0974ba8e7d8967b8\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"06cef036eb8714b7\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"858e810b187081e4\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"147e3942ff15339d\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"d1b6c77780af313d\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"5021f8d0fce9afac\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"54671bc69312feda\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"07c15507dd67e62f\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"d2a2341b0f722034\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"c418d03985b77fa5\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"3fba4c8f4cc81ee2\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"6e38d9b6b5c25607\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"919924842c103417\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"e437474d81669d93\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"7bb0be2b7fd0e9ba\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"b3560b2f4fb5c306\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"d4aecbc9128c48bf\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"a25fbae032b8b6e1\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"aa2a386f7e90ce45\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"855f71680a35ca1c\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"a89adf32ef9fa2be\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"56be4b6176a5c6b3\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"1b6c58d52fcfeeea\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"c094f4a2f95923bc\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"d46e96f6a20a6264\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"ad80d0acd6037288\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"f7255e6e379985ba\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"01f88b584c2be4ff\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"11276c8d538b8669\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"d53bb49f5ade6316\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"c97ddac7eca77a01\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"d6032b8046825cc8\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"5259d3f50e6aaafc\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"7b89ff5e065ef852\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"c99ff94de153e66d\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"d14abee1d98655b1\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"3d6aa6163989d9ff\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"6ac537619afba087\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"cfbc5c5ee691d575\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"8d5075330736c783\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"e6e4ed95eb77b031\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"9bdb33a6af2e3b9d\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"6ad90c5d88e8a15f\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"24c118dd03e94844\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"beed8a2effcdc3ce\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"2bb8c89a58e68fad\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"9b550d44bdfc05c9\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"845b2d3375d450b8\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"3ac110daeccbe34a\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"27f794766bde050c\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"52de5b0aadaa45b8\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"9026f458ded5cbb4\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"dadb37f0fd87397c\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"79c1912e1c9bfb73\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"56b25b7e71c7b95a\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"14f34977c1acd636\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"8a1cc8ff792685c2\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"2b2741ee77d1bbf5\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"9d00aa2ea21fec00\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"10f61f82deeffac4\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"a549ff2b6fadc2b6\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"3c09201abefcfe2b\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"4b78174ef13b55f1\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"e91f9232ccff91f8\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"806549653c19d0a2\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"558cee3fa9ed9b95\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"0f42fafa972b86a9\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"2d3f2405bccd68df\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"7002de6c0476e14e\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"a89e01201188ca51\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"2d40b6a0f7aff5be\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"8f02f7d5c1e54121\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"04a82027ecfb070d\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"1201a01fcf1e613b\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"dc22704e8e979363\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"c72b54c9a322f817\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"dc725f1df7082f5a\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"94423ce36c3cbd77\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"820432f95ac45408\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"312472331a5e1c71\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"58b3d6ea8db3f1d5\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"1ed3770926528ef3\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"243b574fb04e1c54\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"adaeded7f2050e7f\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"907e84163a27e461\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"958c1a701dcd4df8\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"92fd631b74d14263\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"3136a8fbc42dab6e\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"4c478a3c66a9e03f\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"4e24c6844e77e4a8\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"e4e1cb30e6f747a1\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"378de6d1293852e7\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"7e9cef76076054ae\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"dfe54425fb4d32ab\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"84ab9bd553cb8323\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"331336cd74ba9937\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"d3972001301f0b3d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"76073753b64407b8\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"af06541721cdb240\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"f75db358524b698b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"ad8046880937ccee\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"774a7d965f7d7eaa\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"487f52b5838bf754\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"cf03f7d17bb63858\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"9d104fd691d81222\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"afbac651d3c7b180\",\"/knowledge-medium/src/plugins/backlinks/selfScopedProperties.js\":\"ea78226f3a6a600e\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"f90645c3b3ba4f96\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"9d6984db4f3a701a\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"45eaf9ce9f8ddf1c\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"e381c17f5de41378\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"403192e41b51fe3a\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"54fac5749243e154\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"c4c0aae815822165\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"b8adea81ca7f6f2c\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"cdfb55eae7d48ed5\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"7f88f6e55c0b36a3\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"cd95e7f6dd1743cb\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"c1b6dfe605d43895\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"ff97c5748ae909a2\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"b5b6ecb5cc5dfbb4\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"077de3ad1d0f6eea\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"87e8641d532557b9\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"14e1e156d289c17f\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"30c92c5ec2cdaadd\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"1c384698305c8199\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"bb5255c648740fbc\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"94987378d9094fb1\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"6292c10d0177e0d5\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"c923b904fd0cd550\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"02d0a12cda4de24a\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"50536ecf41654e8f\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"d0dd3d6db8b21697\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"caec2642955c24e7\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"cf95c0616a9b9157\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"1be20e4986f2e0eb\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5f86ad96ed2da7b3\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"e79e692487309b80\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"caff8d096cb7b026\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"98863d6757186a9c\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c4e2d239d6117176\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"0893365898d9b5b1\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"5559a8db923d66db\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"a0682396f10851a2\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"cb968412b306b8b2\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"e5f1845a195462a0\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"7e41d55e18509b34\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"3bdc3d6cce656ff3\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"8b1fc2980e27cee9\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"376f68042bca56f1\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"b721f20bbcd60ff4\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"5706408d9dd77168\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"795633ed09d37100\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"1d50792c657f6fed\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"22e8df7b7fa879ea\",\"/knowledge-medium/src/plugins/command-palette/ranking.js\":\"aa7cbc3d529a12d6\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"ab93900a5ccd0a8c\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"226ddb3ccdc14126\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"b3d219aa1ece4360\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"07ca96fc3e36a385\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"91ed81ef539381fd\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"2ea0e16aef912b2f\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"5912e7a4b941c95f\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"a38ad64da473f297\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"3354c9d9bda35ef6\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"edb64d376b3df60d\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"bfcb1c81f690d84f\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"7f4fba85e960b910\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"9b39f39f286d33bd\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"616cb853f1fc0555\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"110851325b481592\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"813fa69bf63fd2b6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"0ad1f1991ba5428b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"57b2555f16886522\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"3d30d8f45a3ae3c3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"be12316df4b74fd1\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"37ca6fef31a74b35\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"9f358605dba1f4cd\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"13940c8ba639e6cf\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"8381a829452433b6\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"c309074a9d3eb5cf\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"a91b49009bb838a2\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"dec19884ae074139\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"876c3d1a718ebd3f\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"2e9b41423db80bd0\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"08edd2ca0d2b053d\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"8bdcd27cc0e1260c\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"6abdbcf96174c47c\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"41f23284ce63fcbd\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"840db7b1b773e8db\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"12c301cffe50eeee\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"09ad60f765f6ffe4\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"fd0f99868a437a2b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"a98a1712fe6ddbdb\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"ef3ee4200bd0f32d\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"5a097ae5d3994a62\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"4141cfc7739c4849\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"1afc7b39e4b73278\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"1066bfa17c74fbfd\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"391c88a4fd48442a\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"a70781c97ad86e9b\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"d72bf65a2a30b926\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"00598658876fc42f\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"d3457b257584727f\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"db73919af7836e15\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"8ad995c4d8a29d5e\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"67e64da5db702fca\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"11b910da7914770d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"c0ac661520a07e90\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"19d7e25ad7d62dd4\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"d3400b059cc118da\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"5569df0e7ccc266c\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"9870ba68932bb127\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"94eb3995c1f635d7\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"d073bc4da9b74e8c\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"039de22d06c385a9\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"861aab47db45d945\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"d090f7ba29bba54a\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"9d57b38a20bd261e\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"11f0535fb6c8a3fe\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"42d9402123f3ccc3\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"d6c24a712a9ceaba\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"15423f5bdef7b8c2\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"296d755a8b6cb034\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"4bebe41a6016eabd\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"d7ee24a6bbd86de4\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"d1b43c6a196bd009\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"4a74acff1c316b9f\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"d08cfe5f5d798250\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"b08b8dfc4f7440a2\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"24a33f5c84251fb8\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"d69eb0cd8c34e15b\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"8e43e1d167b90c3d\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"f16b06384d81a629\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"cccb9949908e21d5\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"99bc15081e276bb7\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"62540657e783391a\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"0e15d02f6516b044\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"536a06ab12412815\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"aff1f8ed3a8804b3\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"c45e26dd53d42ffb\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"0262b416dfd2ba82\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"059a1f82f0f0e787\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"8d5ef60ebf0c931c\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"8299e3c9a634d91d\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"e680124c03de57e0\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"64646f25e017e6d1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"70b3ac0e99b79cd8\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"2a51ba0acc685bc3\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"c5fca976e21f4bee\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"c254102b4c6658e1\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"c34f9f6babc6a124\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"6b92b9d0cfa7efc5\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"197f0c3f72efb99c\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"aeeec20e9bc68053\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"8f85494d8127cbb2\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"b4c77ef857408059\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"e3607083d7038300\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"06138a010a53719b\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"2a055de87cc2aa2b\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"9ffd394d6ec4831b\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"d6bcb4eb63431fdd\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"8d1a70bac5d46e2b\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"98fa34c5f578bc3f\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"6484d5a55e39f080\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"f28c3bc4444079c2\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"142df654747ae5ae\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"9eaaf1f6b8ed8301\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"1cf5eb611b2c8023\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"c567c28ac1cc0de5\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"de09d3881e87941d\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"48be762022d5f2e2\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"583691395ae77a4d\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"2f4ae699695d2d53\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"270b64953e5c8bc0\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"a36bbc709000bb69\",\"/knowledge-medium/src/plugins/geo/index.js\":\"551365a85b0d9309\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"ad23576e2d750d69\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"16f80f79bac43244\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"c5eeabd6266fbd69\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"df27a73c631210e6\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"102afdb9779a3a07\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"6130cdf30be3467d\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"d48b649adfcdd275\",\"/knowledge-medium/src/plugins/geo/query.js\":\"8283e2dd1beca22a\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"55a8e879ea27336b\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"3dd8c07431bc6dc3\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"bd99814f309bec86\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"fa006074ef830053\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"6d7c17965628d3f7\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"069c9da667d36596\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"480b9d98f975c803\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"95ff4d2b9dc68583\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"a2daad90c5ad9907\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"622c385b02296698\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"695cafd61804db11\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"824a40285c04f71a\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"67e745a1c28215fc\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"38dcef3de63e697f\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"9ef091361eac0f3b\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"a78c96dd4a740264\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"c276f8c3c683cdc9\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"cad2ba5474ba87f7\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"b77afe7e0a2bcf1d\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"6f88ddccb584ecac\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"7bff09c6410bf769\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"87c53ce6b92c4779\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"15e1a53e17de222c\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"28b9a33f576c0603\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"4edb2f9bb7ab554b\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"c633617a83577355\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"7ef5ed0864d68b21\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"f65c7e23163d9fab\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"1af2140178c8f4dc\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"7a54b87041f74e11\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"4256a1a72b7f1714\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"36a20a5dc98074b4\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"9885046134437f1f\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"139da7c75984066a\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"66781062e89ad620\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"6251cece796d5e11\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"beee5b427247d844\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"7b79a9710b5fef20\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"5222f8ad40bc8e2d\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"b01c2a8e26538e28\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"11c646a2431124de\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"2a69bd1c642399c7\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"ada386edc4ebf704\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"a6f591157bfb0d2b\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"c6f58129d8dbf10d\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"ce185de5eacd4380\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"0fcdb8c7c92ecb02\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"8e3e6338b99c2e47\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"34f66003699c2afa\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"4faf482a3b3c7e8c\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"b60633f3bf46a73b\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"7ccc38a5cb5eec76\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"71d5ab432aa920da\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"504dad190cf5f0a1\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"e532a5119e943d59\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"2edc72cc3b3bb7d7\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"4adcc157643e4536\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"a5eb74bdb4c16d01\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"3981204b9f602917\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"befabd384e06487d\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"9b031366b4ba01ef\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"17dd0a133cbad655\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"b1d9bb47b65fb991\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"f9364550e1864f39\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e84f223367c48122\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"f8a619782689f701\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"6480d593b787e1a9\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"5ff1266f4c599116\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"04a56f8bc4edb56c\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"95a03e7452e3dec6\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"0cea0f6eb65d42bd\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"9919fcb64e45029f\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"05bc435b5d38a4f6\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"993924b9ca948884\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"94d3c7b254505be4\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"82a5e46fd16fd21e\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"177469e082ade82c\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"80b07745130ca7e4\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"e1f852d6227a130d\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"a9dfc3d6b187d660\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"558a45bf2fff4d2b\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"df67ef07dac4f4c3\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"270dcc67a7fd3194\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"768ae15387701911\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"694d0b69184e9951\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"65b0c23622a3f093\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"e505ea4c11d18e97\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"cc5c09c1c5285157\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"1af4a20596dbc02e\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"d2be2d95035a3027\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"f9c75c9554e27b67\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"c91d4f848b8f8506\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"600097e7666e38f8\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"63435fa3fc63f8e2\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6e047c18df9c95b2\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"e699278bb4736d1e\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"58df2fa4a727a9a8\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"9f267b7f0c4c8024\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"c06ef322dee6ccef\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"6098840e200f0c4e\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"9c5f9cca5233dc8c\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"222215abdf188105\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"59f28834284b0683\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"1fbaefef9fb7331e\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"535a148c6c09ada5\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"e9798fddfed78db6\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"a4d5b4eb863cc0e7\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"1228aa160983e703\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"47601abd2a22074d\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"a95609eaca9a3847\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"cbdd1f9979ae460b\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"55b40d7e09f26aa8\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"aafa687393b74ee9\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"597bb1bc79e80d46\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"05fffff7d507cb42\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"740b36e6ccbe0749\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"979fdc03bb762156\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"89b3a44d5143367b\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"2c487461f14d76d7\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"8af57e0ef4f284ab\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"87acbcdfa27dcb38\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"9b606aba1900356b\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"7471d947323cdeea\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"16d8fd323999bd7a\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"ab44c4c01f8ab772\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"88472adc208c1fa5\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"e39ba4662609c455\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"9ce8dcd06f734f34\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"f25cf914cfd8a2cb\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"e397d6b07b33477f\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"115bce35bb81a14f\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"c5e35b91398dc4f4\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"45afc5a6050861ec\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"0183f6f51555a66d\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"fa196e261384f157\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"9921717254346876\",\"/knowledge-medium/src/plugins/recents/index.js\":\"b1872c6f658a2377\",\"/knowledge-medium/src/plugins/recents/target.js\":\"83f1a3491feb9338\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"a970a4c5f89cd53e\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"18585ca23816a0f1\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"c9500491afc863fa\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"2e4ea35ec0761173\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"4e4a65b50546657f\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"c6c1f96986e6cf37\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"9bdfae9e7600d827\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"1908403f33d3cd92\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"c27deeaf6a2b955e\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"66452009f6fb4cc0\",\"/knowledge-medium/src/plugins/references/index.js\":\"04e7b12bbea3c081\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"836b7ad431c1df7c\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"77dad24da9acc1f4\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"3f36db05153c430b\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"462fbac45dc697fc\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"203c12e180aa61d1\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"e41ce41d908394dd\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"371dedf74c494983\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"782187a3e2dccf52\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"5b9ff25a3e0f3219\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"0ae4485a402a3239\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"fa023872c70d83d7\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"930e3bc6c5c5c624\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"81b7b4e3f78340d1\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"cd81e2ed95d9700e\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"5a124de061199c5b\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"0ce009b229c63bd6\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"618401ba2ed8e7e0\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"407140818745463a\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"2c9cf310c7d63335\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"c7cdff680ee71b3c\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"e41a97084b19b5b4\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"76c9ac72a4179288\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"dbee17c193ea3a5d\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"0be2ace1aec31f2a\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"a6383ffaae59f7b9\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"8476f9f349b110b5\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"aa941d02de0b564a\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"e349bc816619ae9e\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"8d010111c8ba0303\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"7ff2fb79d0961287\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"ae24938d548a5c8b\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"a0f762ad7e3bafb5\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"b7ad4cc26ada95f5\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"9ba4e14aa909ffc0\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"7c91af69e714e556\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"140e896bc5fa1ecb\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"fdff9b2229c59bb1\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"eeffccc092ae5b27\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"8890592684ba1dfb\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"f77bcca481bd6e47\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"a128c27f22981629\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"2824cb9f5d052be9\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"b2e0f02581a88472\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"66cae40c9ab14b60\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"691293852e8d60de\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"fd633681bf06973d\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"bcdefe8b05b9836e\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"0610f62f11360af5\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"d7fe5cf0da6d7f61\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"0dd4a4f5bc98df3b\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"84a4c5c680a4d20a\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"649164a4a0a49684\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"e2848b3292c94af3\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"39d7c2a40cf5ad33\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"cb597cada0556a77\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"74c46bc6d016ab47\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"413df24232d34d13\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"1b278bdc5e5c0d46\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"1747e6b11ccfa1a8\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"3c4844b1f66a1f32\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"47315f1c34168b01\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"6f4e452705123fb5\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"3a9ced13bb0f34b6\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"0c7da4ead2b7a379\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"6aa1d18038b8e90d\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"5f0f65c60a09d3de\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"d1a0b50c91d7ffec\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"6c407a3b4a94d49c\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"f4d34a593b776d82\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"a431e613ffedc793\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"835fe8a2acb2c353\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f97a20dffbb5e136\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"1295a834752478cb\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"9223fa347a1071f4\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"32e7eceaaeaa7aa7\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"729a6a998965807c\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"f37b8520b31f2eaa\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"40f105db4db43d5f\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"164500c074fbd8ab\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"e2e96c0c1b153ed9\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"a8a150f9992250d0\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"c54095018a3c472b\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"12464a89c2f336bc\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"ad2ba356f910e451\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"cdb0f960d907f392\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"cdc4c9915c7ebd5a\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"269f5aed05e3bf16\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"9c3fc9c54288ada8\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"c7b4935db92de9c2\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"e4d3ef5c744cf539\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"1936116291bb2e86\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"cc4a8265e2d709a1\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"18333f66802a6c96\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"6118b7c0c7de97f1\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"07233f96d2c1db36\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"12c3e69fc2c12469\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"d34dde0c0d32ab95\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"a6f90fca202f501e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"02d1696ccda3a609\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"47420ea4ee571c94\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"04b221b078df562b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"00dc2876199a4f92\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"dccc4ef3b39e3392\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"f3b26f117f6cf1ab\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"9715b24f47ae7d28\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"29b0a1f323416819\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"eb3dc959c7d754a0\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"1683698c0bde1bd4\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"e63c0a94e302853e\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a2d6338450ff3b5f\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"ec81c9b4a6b18eb6\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"1081cef015ce69f8\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"3d6bc573afdba638\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"bf189218fa98426c\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"09ca44ae60fbc9e5\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"b73b50987b13a1d1\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"f08a9fe080426bc5\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"3662d5d829b0061b\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"ad6f487ff65a9e0c\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"b378c77d5fc21c2e\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"190038f8e938692b\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"184bd8b7c7e306ac\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"b8971600f46b496f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"35f8cf555b8e5df0\",\"/knowledge-medium/src/plugins/tables/index.js\":\"cfc7c4fbdb6ceb99\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"351411ed6abe86b0\",\"/knowledge-medium/src/plugins/tables/model.js\":\"6e9271844a7bf0f1\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"e5e0d96582023c7e\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"e8d942c7c928e462\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"f618de319731f37e\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"37924782abee9e9e\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"7244dfbd59d524e0\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"e43b5cc60cf18f40\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"04246b45a02c6d05\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"8fb31909a8fc8c0e\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"e62865dada60b545\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"d738ca6f6e75657b\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"f4df867a50de61d6\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"31fc873e865a9824\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"da8c5588f77664d2\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"3653686c91d0c2b8\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"f61c7a14afc747cc\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"47c25592c2839264\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"7c643baecdc1cc51\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"54b88dcf96c49013\",\"/knowledge-medium/src/plugins/todo/index.js\":\"7482a8ddea0e51e5\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"2b99bf4051d6b115\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"c80a0198e0c2bcbe\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"b1ade1b77afb0768\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"df841e07ec1d4f19\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"5a8a85cb0345ebaa\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"7ec8dc0100cce199\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"1cfe67535c7572ec\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"48a15935e1bf1de4\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"687c14c4f8acafdf\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"843017435c163dab\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"b5d01f3519dee5ec\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"a748ba280c497f64\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"53e5e1b7d68711b6\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"e4eaabf0f556b5ef\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"7e4cfa1b25f50a94\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"2be6dbe17d24b43f\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"34de4ff0fa7e919a\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"ae1ce353f94a01f9\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"870fd939f83b99bf\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"34882f3a06b3abeb\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"3e21aad5a1611570\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"6a7637838162b625\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"849f944fce97c5c0\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"7c5476db65844fda\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"89b1128a6cfdacc4\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"e6537b57a9568f51\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"ece33ac0ab49c750\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"bcf8b68ae285c0c6\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"12220e2e3b1f7b25\",\"/knowledge-medium/src/registerServiceWorker.js\":\"4988f7670fb1c304\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"29b0452c66f4db63\",\"/knowledge-medium/src/services/accountSession.js\":\"7b8a47ff7f3be89b\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"70d8f761b6171d3b\",\"/knowledge-medium/src/services/authStorage.js\":\"459c68532bcf8125\",\"/knowledge-medium/src/services/powersync.js\":\"2e100a1c8353d96a\",\"/knowledge-medium/src/services/supabase.js\":\"fc12b8f7f0bcee5a\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"a187a922d2e61b62\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"63305b529cb773b1\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"b86156a6393ab2aa\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"7d40050fb2cf1e70\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"72e0262f93b038e7\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"fe5066ff9a8464db\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"fb2cd228148062ea\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"c811f389772781e3\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"1ca8387e28a8b708\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"9a9a66d263451ecc\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"cdbd55f12c1e140f\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"ea50e607ce951a93\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"4005091f1c26f8ff\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"84da0c6e6885a35c\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"8f147fd8789d2d0a\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"e3557cf98b843efd\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"090ba2c06b1c2ae3\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"3bf0fd927dc02a82\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"65f92efcb0ce84d6\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"5863aa86fddfa70d\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"60c0ded57d7c0c26\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"d9d6e0cd6b262d00\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6243db3f6e4aa292\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"edb0f51f0ffbb7c9\",\"/knowledge-medium/src/shortcuts/types.js\":\"1079fad7ea57c2a8\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"b057b6ecc428c0f3\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"50545d06d6ccddc1\",\"/knowledge-medium/src/shortcuts/utils.js\":\"18b768e615b01b78\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"79b63cbb7d5216e0\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"1bca02c3f3e8f318\",\"/knowledge-medium/src/sync/byteTransform.js\":\"46e61ad49fcc20a8\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"ba120a74de29e173\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"da6b10144e7e4aea\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"0df8c1d01bd55622\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"2a70024caed05207\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"c996e68f92efa847\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"b2717035e45ec38c\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"a03fc987326e82da\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"f1d866c0e81f5126\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"d5983c84a725fe15\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"68d010ae88d2010c\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"7e1ff48e567759e5\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"db4c4e50f2d57ec7\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"250cde068d8e2376\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"ad3fc29c08529fd4\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"909ca4b5d1b4e629\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"ca3d797237af1e24\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"7cc23184e4f13c2e\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"585f5b3a7077f8b0\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"e13ee415815402a9\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"effd3f9cb6248745\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"09eddcb15994bfc4\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"834c1008cd960003\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"6386393cca4fd3eb\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"7b9a23d952244edc\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"87c003791c0220f0\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"2bef92b6b7c71c60\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"6639e4ab1e8084db\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"7992a0d98ea29f71\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"2fa3947a9eaca721\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"e9830a690e533c6b\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"acd4b78655c94229\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"16becacbd37d9bcd\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"696a17e0f3318e6c\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"57d42dd619ec9c28\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"0d6b41b1077fe819\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"88c4232269a1275a\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"944d1278828ae60e\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"c3e24231eec74de2\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"101e7a5d0a7b049f\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"de75768f24fbc960\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"04d80abf98f4c0a4\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"3b6e101683fdb439\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"8d689cad0a5db633\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"e08845b61d8594b1\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"45c479454ea85daa\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"005141c6f801601c\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"23fa5b4f1d341d30\",\"/knowledge-medium/src/sync/transform.js\":\"b8cec9d977e9ee92\",\"/knowledge-medium/src/themeBootDefaults.js\":\"ce807bea3ff4c103\",\"/knowledge-medium/src/types.js\":\"6a72a57e293fd0e3\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"356a2d399897e7a8\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"20b7a8c9bbe6513f\",\"/knowledge-medium/src/utils/array.js\":\"20174199221aff44\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"ddf4fc4cb8009001\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"6d7a5d550992b5ba\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"73d73df062cdf7f9\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"9db0eda0155ee30a\",\"/knowledge-medium/src/utils/callbackSet.js\":\"e26c841709f3d25f\",\"/knowledge-medium/src/utils/clientId.js\":\"f41f61006e4d16eb\",\"/knowledge-medium/src/utils/codemirror.js\":\"21d078b824bc940a\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"a83cd08aead4b9f1\",\"/knowledge-medium/src/utils/copy.js\":\"1445a8d0e5c3492d\",\"/knowledge-medium/src/utils/crc32.js\":\"4f34f228f1c4dc08\",\"/knowledge-medium/src/utils/dailyPage.js\":\"61c82118b08a0c4a\",\"/knowledge-medium/src/utils/dbForensics.js\":\"a30f3e80a5475ac5\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"7bcf17755e1ad7f9\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"425aee7aa5a0d674\",\"/knowledge-medium/src/utils/dialogs.js\":\"7e4f35507b841252\",\"/knowledge-medium/src/utils/dom.js\":\"a82abd2b15dbc211\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"4b082c6ed38945c0\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"7e7b6d112a82c4f0\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"c81af964a75fc306\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"eb4f7b3fbf13d75e\",\"/knowledge-medium/src/utils/flipSlide.js\":\"d980abb0e1d2848e\",\"/knowledge-medium/src/utils/fnv1a.js\":\"a069f40452fdef4c\",\"/knowledge-medium/src/utils/formatBytes.js\":\"8d43338e822a581d\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"d4fd567d25f72c46\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"f440469812ab6ff8\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"ac86b539ef9e2ef5\",\"/knowledge-medium/src/utils/importFile.js\":\"74fdff73b41c0a5b\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"d55a90d03935c56e\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"816a225e83097147\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"004f7e87baa53b19\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"80b035265e49e468\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"576652cf5d986948\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"a66419d65e22cb8d\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"b4ae7f053f54e355\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"dc78de6259a579f9\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"1f62dd9e9dd29135\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"0115074ab245a95f\",\"/knowledge-medium/src/utils/markdownParser.js\":\"e7ff8a7f752f46e6\",\"/knowledge-medium/src/utils/memoize.js\":\"1ec370a4c1a61bfd\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"6e8b2b6964aa8079\",\"/knowledge-medium/src/utils/nameList.js\":\"4b10780aa6155e93\",\"/knowledge-medium/src/utils/navigation.js\":\"b21a5828cac1d20a\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"caf65ea58620b7d9\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"dd65e666159fd04c\",\"/knowledge-medium/src/utils/panelClearance.js\":\"96988ffc8e094a43\",\"/knowledge-medium/src/utils/panelHistory.js\":\"300f03e9ab303278\",\"/knowledge-medium/src/utils/panelLanes.js\":\"113f134b38288220\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"76457431e428c6e4\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"ff90d0acf7c86118\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"501fb48bddc19166\",\"/knowledge-medium/src/utils/platform.js\":\"410772c62cf5811e\",\"/knowledge-medium/src/utils/pluralize.js\":\"c38fab46fd25edc1\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"72e5081babc233af\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"b558c21cfc3e9817\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"ad4ecfb8e4150d1e\",\"/knowledge-medium/src/utils/react.js\":\"0b10d551e1f4fda0\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"dc166d622a146d07\",\"/knowledge-medium/src/utils/relativeDate.js\":\"6833d81f5cd557e0\",\"/knowledge-medium/src/utils/relativeTime.js\":\"20ee9843c4344002\",\"/knowledge-medium/src/utils/renderScope.js\":\"ea4d475d36029e44\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"70278957845d888f\",\"/knowledge-medium/src/utils/routing.js\":\"3ebe3efe88e12ec1\",\"/knowledge-medium/src/utils/safeMode.js\":\"231d7db2c218e512\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"241a3d54dc01924b\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"a25f7a44a14fe2e8\",\"/knowledge-medium/src/utils/selection.js\":\"020a3aa7ef66cd41\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"b3e041a539568ae6\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"f0824c703e8a9c13\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"b26f897eecc29377\",\"/knowledge-medium/src/utils/state.js\":\"5842fc30074be0ea\",\"/knowledge-medium/src/utils/string.js\":\"34774223190d3293\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"94db18839ef3be56\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"db760b1155a7bd5a\",\"/knowledge-medium/src/utils/toast.js\":\"57b43427254a4cb5\",\"/knowledge-medium/src/utils/toggleStore.js\":\"faadb28a5850310d\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"0bbc2bd1d9e49387\",\"/knowledge-medium/src/utils/userActivity.js\":\"e4986d511511183e\",\"/knowledge-medium/src/utils/viewTransition.js\":\"e58c6b6fb66af504\",\"/knowledge-medium/src/utils/viewport.js\":\"470e15d1ff236504\",\"/knowledge-medium/src/utils/webLock.js\":\"0107489a1779b454\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"e569bd5d35e65b69\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"efd64d3ca85ee701\",\"/knowledge-medium/src/utils/zipArchive.js\":\"3a5df3512c6fccfb\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"0ce43f2f8ec833c5\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"c2ac7972b7cbb99d\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"33c8f2c93f31a27a\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"a2251f16bbe5436c\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"4ff4a6de49106347\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"f58773a3d0d5abed\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"dee2debd0374f758\",\"/knowledge-medium/src/vendor/react-dom.js\":\"eb22b43addd8c892\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"d363abee3aeb3aa9\",\"/knowledge-medium/src/vendor/react.js\":\"e9bb6e0f688a9918\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "95604017a636-e0b64752",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"40b083fc927029a8\",\"/knowledge-medium/index.html\":\"40b083fc927029a8\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-BO2kKgyl.js\":\"f76753fd89d2a421\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"5aadabd49369ac30\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-vO6haFsL.js\":\"204fd9328cdf4460\",\"/knowledge-medium/chunks/FacadeVFS-C2B3zivX.js\":\"1e67c99e93766331\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-B5hKruhP.js\":\"eab7a5ad7c118c45\",\"/knowledge-medium/chunks/MemoryVFS-BLrDmt1T.js\":\"aebcfe9cf37c14f1\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-CEExhW_B.js\":\"61b255d6a703eadf\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BCcq7J02.js\":\"6cae9580ead0c4df\",\"/knowledge-medium/chunks/Preview-BwSXMEVd.js\":\"3db6c06a274e65df\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-DOy3EJzn.js\":\"e43759a8697d99d6\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-DAF3wt0Y.js\":\"6b36e2a3bf5da671\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-B8MUuOFg.js\":\"5bcbe59fb64908e5\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-K7fSz2AG.js\":\"767b557010b99249\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BCpxqx4E.js\":\"bdb148a152bec6e2\",\"/knowledge-medium/chunks/react-BPRvdFon.js\":\"05dc16f6747aca6d\",\"/knowledge-medium/chunks/react-CzeL-l9Z.js\":\"d5501166e4d291fb\",\"/knowledge-medium/chunks/react-D1yqBXtv.js\":\"2dae01cf6d074962\",\"/knowledge-medium/chunks/react-DMufiNDL.js\":\"201e2c380fa4251a\",\"/knowledge-medium/chunks/react-DsXc9-za.js\":\"31e2d0a33c0dbc97\",\"/knowledge-medium/chunks/react-DuWPYUow.js\":\"934aa876530e13c3\",\"/knowledge-medium/chunks/react-aefi1nB6.js\":\"4e307f68e57738bd\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Cb2muqRB.js\":\"f8342dc76ae928db\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BQhJjyB4.js\":\"a8c620146ee0e099\",\"/knowledge-medium/chunks/react-dom-server.edge.production-CLQh8ZyK.js\":\"a20a1d44434fdba8\",\"/knowledge-medium/chunks/server.browser-BhA9lc0B.js\":\"b032c50e13626ad9\",\"/knowledge-medium/chunks/textarea-Ce9wgk5k.js\":\"6d334b61e5b9f325\",\"/knowledge-medium/chunks/ui-Cwa_NjU0.js\":\"aeab87ddfca3896d\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"0df82c2e50d3a225\",\"/knowledge-medium/src/appUpdate.js\":\"e567fe621c7b3805\",\"/knowledge-medium/src/appVersion.js\":\"196c139e0d228bf2\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"79813f4d3f3dabdb\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"fd3fcbd45ca77777\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"9693b017a949fd39\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"6387d99e99818d0a\",\"/knowledge-medium/src/components/BlockComponent.js\":\"e7c73319143de868\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"5c70c561b4d087c0\",\"/knowledge-medium/src/components/BlockEditor.js\":\"900d990a0bef19fa\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"d46f99b5d7fa2e2d\",\"/knowledge-medium/src/components/BlockProperties.js\":\"c0f7bcee348fa640\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"03b44b2302d52fc7\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"2af4d41528e17166\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"e307d3dcf9853ed5\",\"/knowledge-medium/src/components/DividerHandle.js\":\"645558b472fc06a9\",\"/knowledge-medium/src/components/DraftEditor.js\":\"39907d480499f276\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"567cf74154cdf470\",\"/knowledge-medium/src/components/GutterPill.js\":\"1226ddcf8129330d\",\"/knowledge-medium/src/components/Header.js\":\"870147aac02015bd\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"6db8b64fe352b340\",\"/knowledge-medium/src/components/Login.js\":\"d9bc91ba49274bf4\",\"/knowledge-medium/src/components/SourceReview.js\":\"3c06c042ebb67a2b\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"a88a5c8e984a5114\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"f157d27eba4f0edb\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"7eaebda505d85355\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"fb292b24cefa7932\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"36f8b8cfdcc450be\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"064feab7620e6c99\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"658932fff0ad0ba4\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"b11a61e5db85b4e1\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"8cb68b4e2521a284\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"191c4ad0ba1ee631\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"3aa615aa03e5b18b\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"5ad174c0bb71e4ab\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"691651cb4b952848\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"4a7816c18d3deb4e\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"4e943ef4f5e487bb\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"d26f0701b989e727\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"b1db858cd28b911f\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"f9e32e22fbcde9b8\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"fd26649aedcf9a36\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"f148cf45d25331f8\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"6a5880f835a7bab1\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"ee4818ae99d09ebb\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"82543166b855fd94\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"bda47ef92192b279\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"bf19f5ff5d829260\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"c0e8b1125596d5f9\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"031b1011a49eaf72\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"e625b455cea9ff7a\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"b60df85034965bf8\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"3108860f339114fa\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"96a2267812062c28\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"041df958e3d881f6\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"8333ebb702e778e8\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"761a863587889c18\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"2da86c12eed22343\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"d4eb871dec2e5d3c\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"144787a5ebb217e4\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"72332e7112580166\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"4c1d6fa768a25ea8\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"0831002eb052f5b0\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"64c3863556ea71c1\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"0ff50e94f6b4fea3\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"d23a60d0ad91907d\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"147ddb6f5d9dc870\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"94e0c81a1108f4ea\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"82965df1589fc1f2\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"495820f3fefd9434\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"e8bbc5abf1d4b17c\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"f6e0e6bc19c2d357\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"cb3d5816df857c57\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"0dca6cf9cdff5622\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"10175491621c68ba\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"81e556ad569ea0d7\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"32d5a9c4ffffaee0\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"c777856be2318a4e\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"23f74cc1e88ac768\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"ce4357c29adf93cb\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"77ed0069734fa77f\",\"/knowledge-medium/src/components/ui/button.js\":\"b9b7745dbfa40a6d\",\"/knowledge-medium/src/components/ui/card.js\":\"524cdc753b654b20\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"824b9b1658ed5222\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"8787ff8a25bc85c4\",\"/knowledge-medium/src/components/ui/command.js\":\"15339c976a86d0f8\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"b30bf4ce108f35ae\",\"/knowledge-medium/src/components/ui/dialog.js\":\"5fc088c6fdee60b3\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"c54afb21f5c1fd1d\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"a6a1eb6be55b90d3\",\"/knowledge-medium/src/components/ui/index.js\":\"a73d252a535b53dc\",\"/knowledge-medium/src/components/ui/input.js\":\"20ee43ab29e21805\",\"/knowledge-medium/src/components/ui/kbd.js\":\"60ac8dc96bad27a7\",\"/knowledge-medium/src/components/ui/label.js\":\"7635939f9546eac9\",\"/knowledge-medium/src/components/ui/textarea.js\":\"68479783fc30d3f2\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"541614bce6d383e9\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"391d9d220a0d49a3\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"dd5c50b74a674337\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"58dee25d210a4d31\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"d78aca06681c757d\",\"/knowledge-medium/src/components/util/error.js\":\"409752dc9b16ddd4\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"81821169d1b61403\",\"/knowledge-medium/src/components/util/suspense.js\":\"89cd9acc714a0eb0\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"c1fb5fe5a26ed4b0\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"7a00fbc307055bfa\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"698070c6054e2bd2\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"580d81481e389b62\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"ea949e5d83e0ba30\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"efe115510b854653\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"415d743b8d6aca9a\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"0161bdf83e3770c5\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"9d40fbee87ad9e44\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"6dd0df6406572398\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"9893a843cfbd29d4\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"cb408e51fa109293\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"93c5832bf7dbc621\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"0522652b34e1d903\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"6635f19d3df3df07\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"847046bc11f86cf2\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"9cfd4926a574b801\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"6ae1ae601471f0cf\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"b24d15ca02a38604\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"7570e0d3a09656ee\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"1d27c91fae0e05b7\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"eb86cf79ce2547eb\",\"/knowledge-medium/src/context/block.js\":\"d0e4ae71545f3722\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"e91c7e40f5207a0c\",\"/knowledge-medium/src/context/panelControls.js\":\"9b6bcfbf055d9d85\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"76e1b22bab17e7e3\",\"/knowledge-medium/src/context/repo.js\":\"19d2e31c65c78641\",\"/knowledge-medium/src/data/aliasClaim.js\":\"afad9b9291f98596\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"5b25865245bbaa15\",\"/knowledge-medium/src/data/api/blockData.js\":\"030eaf6d092f24d9\",\"/knowledge-medium/src/data/api/blockType.js\":\"c74e8448ddc8fa43\",\"/knowledge-medium/src/data/api/changeScope.js\":\"317016bc2c3fbe80\",\"/knowledge-medium/src/data/api/codecs.js\":\"9c7f32e942da9350\",\"/knowledge-medium/src/data/api/derivedData.js\":\"7b921d83f0245b24\",\"/knowledge-medium/src/data/api/errors.js\":\"911d8e30f0fed6d0\",\"/knowledge-medium/src/data/api/events.js\":\"2decbc90140b9c4b\",\"/knowledge-medium/src/data/api/handle.js\":\"d7a201881330a8c6\",\"/knowledge-medium/src/data/api/index.js\":\"a329bbd4eba1ee98\",\"/knowledge-medium/src/data/api/mutator.js\":\"5ecd729942daf5d1\",\"/knowledge-medium/src/data/api/processor.js\":\"47f817815d5f5029\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"329512110917f4f6\",\"/knowledge-medium/src/data/api/query.js\":\"434077d76a33c5a6\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"05c5993a4bfd9b6a\",\"/knowledge-medium/src/data/api/schema.js\":\"d7a201881330a8c6\",\"/knowledge-medium/src/data/api/tx.js\":\"d7a201881330a8c6\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"1158c8b3e5204bad\",\"/knowledge-medium/src/data/api/user.js\":\"64927f45f435b936\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"23d0d85273bf7482\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"dc973c3398f42386\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"7f77b76bacc0dd6b\",\"/knowledge-medium/src/data/block.js\":\"021215284ad85104\",\"/knowledge-medium/src/data/blockCache.js\":\"e5a540eb6c499a6d\",\"/knowledge-medium/src/data/blockId.js\":\"c7c77dcb626e9f61\",\"/knowledge-medium/src/data/blockLiveness.js\":\"4a732b2b55bd344f\",\"/knowledge-medium/src/data/blockMerge.js\":\"b046bec55b06a965\",\"/knowledge-medium/src/data/blockSchema.js\":\"a618286c8aa9640d\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"c6b19f6ae2e8edb4\",\"/knowledge-medium/src/data/blockTypes.js\":\"4073315384386a08\",\"/knowledge-medium/src/data/childrenView.js\":\"0856b244dc166066\",\"/knowledge-medium/src/data/clientContext.js\":\"a1e75d64b9d444f8\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"63a6273f3238f28f\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"f6e81b1d9716de75\",\"/knowledge-medium/src/data/derivedIds.js\":\"0b37600a136b3159\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"b3d665e788144b84\",\"/knowledge-medium/src/data/facetBridge.js\":\"c22e58ad485496da\",\"/knowledge-medium/src/data/facets.js\":\"8d72283eaf75022e\",\"/knowledge-medium/src/data/globalState.js\":\"22e9baaaae60096a\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"1cd7b6eca44df45c\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"a78a6b529962c56c\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"643a7a506552f26f\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"f7bc4c05fefd2603\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"ce4dc76ef5f5a121\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"8b0302936d6171f0\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"151031b461c717c8\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"9430d1de945fdacb\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"9327dc5bb986e64b\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"9411de8b63583c7c\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"8f0004a10f8a29a5\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"57c8eb99c095f733\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"88f3398c7a2dbb1a\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"dd4fd74e87e4500e\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"1ad02b35ad69f9f1\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"3352864a8f3ff025\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"8eca985f28c6508d\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"c249694668ecd9b5\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"990a8b1472f5ae05\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"e3d1b8679b7935c5\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"8a4e7988c0147843\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"73c29fbaf0fe4285\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"83d8fac20cd64692\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"8c96e01770a25caa\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"dec9d9b899c27993\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"2a30b9aab1e0f49f\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"70bbb4d4d66e0d4d\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"4dacf0fa50015b36\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"d0765bdb2d4d59f3\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"1527ab831a7f162d\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"4e6a9738203fecf4\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"c8b064855e815726\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"1c6e42ba0e967740\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"0c4ad742b318073e\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"b9ffe8447803dc15\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"5341c64154fbd7a1\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"e9d42920f913065e\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"5861b326081a815f\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"f68aace977e71eda\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"b72d2481bcb28974\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"e5a0f1494854cc51\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"58762f7287da17f1\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"d477220e7891a45f\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"4039a10ec33df686\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"52905f0197be8a37\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"ad0fb1812e885f83\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"d12251eee5cc602a\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"48b236309d54366a\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"0f6c8067eb48a146\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"6d24d155466d35db\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"9c789acd1c9e46a3\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"35a3428fd25efd86\",\"/knowledge-medium/src/data/invalidation.js\":\"9120c4d246c6a395\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"601a5e669e71bdf2\",\"/knowledge-medium/src/data/kernelPage.js\":\"316fad00bbfc0820\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"f3763a90904b1919\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"00c66e23d0f7bd87\",\"/knowledge-medium/src/data/localDbStorage.js\":\"3286543d2857feb8\",\"/knowledge-medium/src/data/localDbVfs.js\":\"cb03f14d74610cd4\",\"/knowledge-medium/src/data/localSchema.js\":\"ce16bb6e037ce0a0\",\"/knowledge-medium/src/data/maintenance.js\":\"3aa6548a10811401\",\"/knowledge-medium/src/data/mergeProperties.js\":\"9d794ba022756dda\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"706cf45931999afc\",\"/knowledge-medium/src/data/migrationsPage.js\":\"fad6a0d001b79d11\",\"/knowledge-medium/src/data/mutators.js\":\"fad881677662ff31\",\"/knowledge-medium/src/data/openEditorState.js\":\"0cd3463e4e48e52c\",\"/knowledge-medium/src/data/orderKey.js\":\"e248cbaa645f87af\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"90ad771567d55a90\",\"/knowledge-medium/src/data/outlineSurface.js\":\"fac28c26b1d3e67a\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"e042492611ce7555\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"d5652365865e6c3a\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"fce74132fcdada84\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"c1c7be6c16dc8c5a\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"0b80334e3ce24e76\",\"/knowledge-medium/src/data/properties.js\":\"1757919f1062ebee\",\"/knowledge-medium/src/data/propertiesPage.js\":\"4195c8ba3f9e7fdb\",\"/knowledge-medium/src/data/propertyChildren.js\":\"dd36c27bd218e331\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"b79d2d8dfe5513bd\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"b015ce09423f6293\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"2a400aacd66936ea\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"8ae6f1ac3a92452b\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"a82c0eb8a5ca195d\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"f1a374b5fdadc03f\",\"/knowledge-medium/src/data/propertySeeds.js\":\"29a2799e50fd12d9\",\"/knowledge-medium/src/data/recentsPage.js\":\"679295fa3a5cb244\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"e8928bda4ea00819\",\"/knowledge-medium/src/data/referenceBlock.js\":\"5ec6989be2878412\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"6e4a5601fa2810ff\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"9ece900609cc9fda\",\"/knowledge-medium/src/data/repo.js\":\"5de52552d6a9ac83\",\"/knowledge-medium/src/data/repoProvider.js\":\"68d0513e288add2a\",\"/knowledge-medium/src/data/rowProperty.js\":\"d7afc4926b57ab7a\",\"/knowledge-medium/src/data/searchFilter.js\":\"694f64670dde8c4c\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"cd90bd811f27a8a6\",\"/knowledge-medium/src/data/stateBlocks.js\":\"f2ab6eac42fbe879\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"cedcf083b7f563c8\",\"/knowledge-medium/src/data/structuralInsert.js\":\"e00d22589718042d\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"01f241ee382b210f\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"3c70e899cf72f1a7\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"c00b2a26332fb0d8\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"e35888852a1f16f1\",\"/knowledge-medium/src/data/targets.js\":\"0ab5324d4889815a\",\"/knowledge-medium/src/data/typeColors.js\":\"506af5973d4a2393\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"0ee7628aed889b77\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"64cc983963ddde2a\",\"/knowledge-medium/src/data/typeExtraction.js\":\"e33d1d2b8df5c394\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"c0748b67c6d272c0\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"cb177ec8825ea6c1\",\"/knowledge-medium/src/data/typeSeeds.js\":\"8c52f182b16cc534\",\"/knowledge-medium/src/data/typeTagger.js\":\"00cafd44481e95ca\",\"/knowledge-medium/src/data/typedRecords.js\":\"71c3529ded01f56f\",\"/knowledge-medium/src/data/typesPage.js\":\"d492c2f89bf3b601\",\"/knowledge-medium/src/data/userPrefs.js\":\"99cc855dd2373028\",\"/knowledge-medium/src/data/userSchemasService.js\":\"0ab2d5cb5fcdb6bf\",\"/knowledge-medium/src/data/userTypesService.js\":\"ee360bb3a4547e25\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"5d5ba0c4c2b42f86\",\"/knowledge-medium/src/data/visibleChildren.js\":\"de9496fde3670a34\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"c1c15832e2874f72\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"832ac4bd1d2ee0ed\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"f963bba9cffd598c\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"71637be6778f7d09\",\"/knowledge-medium/src/data/workspaces.js\":\"9d2f8505af003410\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"af979c414cd41b37\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"25bd9f04cf5c7b18\",\"/knowledge-medium/src/editor/atTrigger.js\":\"a6be28cd91c39838\",\"/knowledge-medium/src/editor/autocomplete.js\":\"d619048b6093841b\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"b352150a957c74b4\",\"/knowledge-medium/src/editor/contentFlush.js\":\"bf9525fb3b14a32c\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"eccf71d42465c946\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"1c9fa45410eb4567\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"ec794685b51de6cd\",\"/knowledge-medium/src/editor/insertImage.js\":\"14a07981002bb4f0\",\"/knowledge-medium/src/editor/openReference.js\":\"47837b877d3fe3da\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"16bf12e77c8d1e9c\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"99d2c8c4e84b03c5\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"fa356594c2f14088\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"584ce97a2ca8605b\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"441542bc1d832ca9\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"f93876bbbd448566\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"74a2499deebfc97f\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"34185f7d38720eae\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"1329f60d70623056\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"cce4c8406662a3dc\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"fe901da41a863983\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"1dd55b45cc5346e8\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"7749ac63f5a0d0e0\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"8286eee0d2ff93fa\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"979c17d54b5b6609\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"f94427699f37fcb1\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"5b886fe1593e2a72\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"ff6d05f489f7f072\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"13ab2b3f842d6783\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"a4d814a5bb11a5e6\",\"/knowledge-medium/src/extensions/core.js\":\"95e9f2b73ac210b0\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"402da54fc71fc54c\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"0de348183ca28541\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"b1f6abeebfc11fe6\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"2ee7a634a0d5961c\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"17b84604902f3ded\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"b0ef49d4c88e9afb\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"7ce499b4ce8c4cd1\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"bffe42206fe0cd88\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"ed2e6c108a8835f0\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"2aad69ac48e3dc98\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"c8097961a5b698b3\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"956c96af132180d2\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"d24f9deb4c86dde5\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"842c051854b81569\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"0b0e7bc11ed92c42\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"5488aea0faba45cf\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"f3316552af6618e4\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"6f5e3efa1c08cc11\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"cfe2d75614ba9a7a\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"3e0dedc4b394c159\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"cd89749d41ffcbea\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"56c33a62997f11c3\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"e53bbb563df2cc80\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"5c2c2b12f08edfdd\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"4c43a71e6be9d660\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"9de1baa30e329e57\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"a49a717cd0e49343\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"1c2caae8b8020a50\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"d31d5de3525eefc6\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"80d353e3fbfda0c7\",\"/knowledge-medium/src/facets/facet.js\":\"6d800889ffea8c76\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"30e4298633057754\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"83c59a4f28f8d041\",\"/knowledge-medium/src/facets/togglable.js\":\"d312a285f0569637\",\"/knowledge-medium/src/facets/variantFacet.js\":\"2355812e2f098ba5\",\"/knowledge-medium/src/facets/verbFacet.js\":\"412a4b7a496e41d8\",\"/knowledge-medium/src/hooks/block.js\":\"38b101b579a53e39\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"5837234cd2cd8e9c\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"a7839ec98ac7675e\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"6cf7dccee3586f61\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"ad15accc43ef60d7\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"73f393754128f176\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"b2f95c4526712fcd\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"055f13ede04944ce\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"c2b211a55ec02c23\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"e273f61070553e7a\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"818f347affcd0b29\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"c77c99c23e94f45e\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"0a218604b8dabad4\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"77276a50f2f6998a\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"656d04a0d86ecdc4\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"0e7d906d897f9ed2\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"5bdde76ab2c62a93\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"b115fcd6c5d12a1d\",\"/knowledge-medium/src/lib/utils.js\":\"ab65cb96256595f1\",\"/knowledge-medium/src/main.js\":\"f5d6b46d5f0d0fa1\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"46a784f10356dabb\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"eba072de19131187\",\"/knowledge-medium/src/markdown/context.js\":\"00f600b75ec61160\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"acf7dde44347284e\",\"/knowledge-medium/src/markdown/extensions.js\":\"71902522d2122baf\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"a3d6d58ef6eca509\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"47209b705fa019eb\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"59447d4f8250c136\",\"/knowledge-medium/src/minimal-editor.js\":\"c38904681dbe6261\",\"/knowledge-medium/src/paste/armedCut.js\":\"6104d622bf366736\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"49ab5909a886bc33\",\"/knowledge-medium/src/paste/clipboard.js\":\"72a867540e23a8f4\",\"/knowledge-medium/src/paste/decision.js\":\"b0e59abf562cb58b\",\"/knowledge-medium/src/paste/operations.js\":\"29ed4f32f1d02425\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"2fc1b28c822db6e5\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"6e660727b168d888\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"1b69d708e892320b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"d0c54c8c5a353442\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"bdc189a52dbcaff0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"e4c9ff29731c21ff\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"396655e4d570ec16\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"e763681c4d4d412c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"e6c8df6719750dbe\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"ef92f256f976de32\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"9c279a5d3c27bd8b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"bdf8090d1a8cd470\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"d4fda5fa3c55874a\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"fca5457dda15266d\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"6b9572fc0a18ffae\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"2a497436e3f63835\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"206b3392e7de7da9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"82b9bc8aae639d39\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"06f1dc9c495de355\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"22a75debe7e1aa6c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"e0df1dd63c445c45\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"f0937fe9bb608fea\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"14ae1005a4c05b32\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f9c5c1d5b1e0bf67\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"641c21612bdf9bb5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"4e1c826100139623\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"06a2c38a948a2be7\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"4c53fff37c3d8788\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"7d52887a8461cbd5\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"8c80d7404c28d65f\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"93f38d12b63d92bb\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"5702af5e8856b58e\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"083fea5cb69e4f5e\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"a571b626a57c5fc5\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"9c14b4c752eabcfb\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"49a0f560f6b9db82\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"55697ea6420c4599\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"5a4d25ec928cb3e6\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"36e82f1ebc0b6b22\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"9ace5774e38a2855\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"777d2b7b9291ded2\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"f92a3694350fb696\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"ec297c6c0f301c04\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"f9d09e8a4308e7d2\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"9f00bc9bcf9be59f\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"0ee746e63f0cc3c3\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"e1b9ba0441111eaa\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"5fa922674ebdb92d\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"a96782fd7f0a0f33\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"b272ba898692227f\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"eea7b12187c82a14\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"d424c0660120b4ac\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"d31c519cf73b0a08\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"2bda46cf07e032df\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"93c7be4f719ef04c\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"6987a1bf41563971\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"6bc0c1322e708df1\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"f5ec5699095854d6\",\"/knowledge-medium/src/plugins/alias/index.js\":\"74fd210d262cb866\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"e0abe13bce2ad067\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"5c0d662893ecc76b\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"adf8f92e5f81b3c4\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"7f25d7b18f344c46\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"39b637744b0e2c8f\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"6ab2a3278151d55b\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"320847c978e92655\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"dde7470c00887d02\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"feba05d148e018a1\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"6daa65abd3e96d86\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"a20ba2e24ff5fe5b\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"01c69ad95cd8ee17\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"46ea2a099e509c8f\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"c8b3f09deca4265f\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"21a7fe47f3505207\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"bab540baabfe90db\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"a1f670c3c73ef7c6\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"2299d450021bd414\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"13c190605e384c72\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"fae233e667f2b06f\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"c8a7da83057f28f5\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"92c55a8d46cd2dc8\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"287ef6ceab312fac\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"a8c6ffe68bb8064d\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"371ad525498135f3\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"dad7fab4e9528a40\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"a68496538dc2dee7\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"defa8975a1e3ea58\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"0462018a1e5abc98\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"f23c995e68efda04\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"cf29e801555a2efe\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"2bb3485ad4739a06\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"d6c05834ee84846d\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"718257f7f5a3a161\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"95dc5d4da530cf23\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"a19803f67cf7fb77\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"aa7233c74ee809a6\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"2bcbcb084b866db2\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"a442aae3b9a32789\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"a0cb6ecea65fae36\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"98666c6e604c871b\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"7eb635cbbbd4ea7f\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"14bdb9e4a2642944\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"8a7a719f705838cd\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"57e1ce2bec6aeb3b\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"81d167c6233330a0\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"f15c5e8145fdd6ca\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"403ba94ef84bce22\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"f0dea2004ee6d490\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"28b99c51cbbe5db7\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"f3352b3c1c4e8215\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"105ead406be5edfe\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"e3a0e48edfe333bd\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"90181150272fb83c\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"43b1677b0f03fcc8\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"fd50aacea66dae35\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"41d5371f0c633161\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"d21ca73b673c9230\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"1fee6c0a8d67bde7\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"72c9973632659efb\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"f0f3d84d171ed4f9\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"8967903390089333\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"c377d298860a9bdb\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"37ac91eee3d97fe1\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"5607a12b22750861\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"5f18f148b9b9b9f4\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"c672f8be8093dcb1\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"72bc6552fb6c6dcb\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"3f4ccd8e1fe9d6b1\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"f4b1ac1cee5b2e05\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"c348f818143da3ed\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"1bef55d11ee1b7da\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"9c9c81d533eb5927\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"6d70cd6a03ca6020\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"967abcec0c249c30\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"4a9219ffd9f482f1\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"3b7b05f43a946bf9\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"e1e6562f46e3c946\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"23ede8658055c704\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"da1c50793b93ee76\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"330b6dec1a7b6d38\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"4d7a691433e79548\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"10a5a8d371020dd4\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"72d453d16a98fa8d\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"ae226402d8181023\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"1b457fa6c272ea40\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"756a3f2bb6957dc1\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"e9f7522cbad6c568\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0d94deb7765a00c5\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"dd0f20fd635a83e6\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"c56e0ab3d72e4fe1\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"26b26c5f03d94b18\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"d6537ebc02d4176c\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"c8787811144ffd0e\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"de3e1c8f122622f1\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"85e63582d2d01ab9\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"70e87b33dbc59def\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"a1bd43f350efa3f4\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"fe4327b571d1c204\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"7de5d90294398e5a\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"b874104d1b436293\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"8b355cf154be374b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"c8c0591cc78dad39\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"03778bc51b56a4de\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"5f5c52a816f06502\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"53150f86d6cb0c45\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"42f9118a046563a0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"dea9e21308fc068f\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"c4cbe5c2107c8430\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"c04e6ea10035b00e\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"79d29564d3eaa8a1\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"dd73236b2c66863c\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"63ee42da4df24f9a\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"f4230421a21ef21e\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"7acb237d7b3d5b82\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"3443f03264b6d751\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"8416f19d95d70545\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"7f9f358e2bf2ea88\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"9ce160526577aab1\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"ec5d8d5f41dd5cbd\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"f07d345aba0ed3db\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"bae6535958cfa146\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"e90054c755ff459c\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"e656c21ced3e71d1\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"e509557ad959bb10\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"88a8c55e8b67684d\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"4da2f7724d595761\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"a4ae5c00552a6c0d\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"875f6956306ec317\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"53587f79ea68f94f\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"593764f17119c306\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"8793d82eddf4aa87\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"c6573f5f0a5f0771\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"4bc7cd2b01c5e3b1\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"7295e5eb9a6d6483\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"054c3dfe6db8dd26\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"efdaa0f4845da35f\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"445c22666e45cd27\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"49be6dfd0f44d68b\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"41a2631f58b07017\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"a60bf64bfa1222a8\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"960768ea6447234c\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"5c27eec2902b18ed\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"10873161320aacb0\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"0be33d781adc7ce9\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"ae037781f429f84a\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"7a2c48e0d45e71ff\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"ab517ca09c11da5c\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"e74e55fe752185f4\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"dfa335518ac130fe\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"267c965d910ea702\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"0584958d33ebb59a\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"cbe263b39f823620\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"3c22815d7d7a5a67\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"05a661ba1eafddda\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"e419b2d24cdd88d2\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"0c254025ca393da2\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"4d00d3cddf565531\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"ec12782b705cb621\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"14225574d1d62216\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"f0ed236779252963\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"afb4e74cdbc46692\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"fbd475d5d0538176\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"48adb3185762b0ef\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"39bcc815ef159efa\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"47c1e06231f853cc\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"f1e7fc5046da10c0\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"07f39195634c7d96\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"cddfbe1e4cfed26e\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"0bc5caa32aeba3af\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"4969e41577c1f85b\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"3ac5ce31385df070\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"47590e9108f6c8f0\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"f43dab3261ccf045\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"3dc3a5df134dc090\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"59dca0449504ea18\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"8fe82dc20a9484e5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"b2f116e33ef27aa1\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"9966e3b97206c266\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"87e9801b226caf0f\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"fa6aa9c203c6e560\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"4529341092207fdd\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"0bd8496ab68c0d7e\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"d156ad5f1fdb32cf\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"bceafd28ca830d41\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"367c99d3c33cc9c6\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"c9760266140f7922\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"d9568725775add20\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"175d1a1b4c0503a1\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"74673674eb2256bb\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"17f57651bb8b51e9\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"d080ee8a50b995d6\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"addbd4bad98b89c5\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"00792c59e8bbbb03\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"e96b5e34ceb42543\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"2025d022da281192\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"05daa898b447a8a7\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"e7534c71636f7238\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"93315bc4cf842bae\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"0b2a5297795463cd\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"d9aee0c9dcbc1b9e\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"fd830f2c2475c204\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"c52276f9e686e279\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"36c00ed8d28c054c\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"9dd1ef4eab98c4aa\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"dce236c861be088a\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"0a57b4918891899c\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"61815e466a730d3a\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"b9858ac8bc7f58b2\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"96cb50c988c05cf7\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"d30835210b13899d\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"d46a263a6acd6b82\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"0ff48004b40ca98f\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"fa2292dbd2c3efb3\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"c2156f81ee45ec09\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"2ff4a334dd178d26\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"8293609b69f5a735\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"fea4b3a841e6c005\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"ccd70cb9e377e826\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"2cd385b265a63d2f\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"421511761eedb67d\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"3d2d89cc19434d11\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"b146cff37b0c490e\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"54645e27834166e5\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"5d00a306b6051f24\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"1d9ffdff07574219\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"d710ed9c0b9ea746\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"e821dcc16a7c2ebd\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"438fb70a366f8263\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"d4c7a73dd9b52415\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"c0c31c5fed87faf6\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"c1148bd4379c9751\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"05be07483d06c3ae\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"5dd03d8b537ceb12\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"e2eee208a14b4942\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"ab630f1bc258aebd\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"f2b1cc4277cc5113\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"8c00a41ac9459a46\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"a63e66bdc5a26754\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"b246a6e8c3bd3a2c\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"fca42d2f366e5771\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"57d8687c91c862a7\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"79bc19f429bb32a2\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"b83e5f76a15cc74b\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"9eeb923197cb9da5\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"fe46b20aa566d862\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"822bb24c00a4a3f2\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"df5e4491d13389c8\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"25b1c542cd7fe495\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"f30e049758660524\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"319fb31dab1a578e\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"7fefb3f5e133e5aa\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"3e8cf211240cb0ec\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"33d2dd9e7c2ab50d\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"a0692cef006a722a\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"7fa23c76b86b55a5\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"3fbdf89f7119fa6a\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"90de71c7e5ebad74\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"8ade9b1bbdfe55a6\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"c89c0ef800e6c88c\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"f02d6a15ebec20e8\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"61097625bc7622f0\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"583159ede535a025\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"f1a1e500d9936121\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"1112b17e354942c0\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"f57a731a5498d2a4\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"b469359a2111aa4d\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"d5dfc0afbda6e4d3\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"3e60ebbb2692ee16\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"75b30cc54248ceba\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"ee2e346cf2eb6c86\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"67f0f641cee421b5\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"da5ae1a020674b5c\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"91df59dbfaf3eafa\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"670324cee0874bb8\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"de99f5781b9ea6ee\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"b915910f5e0e82a9\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"8a4b873cdc64ad9d\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"e6d70cb57e7e1f9d\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"077ded9a5d85c174\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"09f201dffb5bb806\",\"/knowledge-medium/src/plugins/geo/index.js\":\"3bb5e077c8f86d83\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"437220fdb8ff92be\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"3bf4819bba4309c8\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"3f2d2711ddbb7954\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"ff2a7d0d7a24dcb5\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"af59f58174874bf7\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"3495e5ada9cf1244\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"abfe325adc124988\",\"/knowledge-medium/src/plugins/geo/query.js\":\"84837e4c3b097da5\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"84b269cd5bcc622a\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"172ffef68c53e704\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"d60b1f8db7c75d45\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"8a1112bdeaa93579\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"5fca704ea1717bcd\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"246f809ef05bffc4\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"8911a2178c3cc96d\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"dd711a7941b94252\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"e012a96821fd7933\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"a09236cb4f25389a\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"76168e4079278277\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"78cb84f1fd946530\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"43368886b2f468ff\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"cb7e81bd7849f47b\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"4fd1d25764e14e7b\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"284ae811fc797b19\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"7fa040db3f5f0479\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"3378f3d543f140b2\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"5d3a5875eb416ad8\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"a7146902787a56c1\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"f0c89f1de39d2cee\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"47ac164c48733100\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"e4c50082baefd1d4\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"101d28d549bdb711\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"03aafcdfea800005\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"274cba744883c751\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"d2249921beb936e2\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"60d61536a3475f7f\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"a5fd20bfe814845f\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"8ac4349c8ca44347\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"0eeae32db10abef7\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"59ca79d497db8b40\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"13a0282b642959e6\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"842ade16378ca73d\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"5273abfcc1282a9a\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"6662a4a5bd2131fc\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"0df21cd28632258a\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"3ce1b292ecd5151b\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"3bab54a756412496\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"b4199d5c4b605a78\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"21397778de966ada\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"dac544d10dbbe390\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"cf81dbb686b50534\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"1841fe53d0545a1b\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"c0f166d41fbb6064\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"1e44568d19254bed\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"9622fd2000642ea3\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"78fceade09377049\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"6005da8d0ef4b71b\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"6d3089c04c711ea4\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"8c87e86983bdc64f\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"2cae77616245b9e3\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"e5b05fa257aa1694\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"43cb865646e3abce\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"a17446699aaf479c\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"17028b94a5abf5f7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"07e230f9e0d541f4\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"bf895c47f639ea4c\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"2d7fbc1fb34645e2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"e158c18e9fb1d0da\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"a3616efcdffc6e0c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"fe1faeb8b3139ba5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"525573f9b6fcfa29\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"5854c70687a1de44\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"95db09f94e63aa92\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"5f59551396cda6a2\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"8f49952e85aecd38\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"c5824e3bf43ca20e\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"9df3de3ff4ec62f4\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"f3796ea5315b9efb\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"7c6c17e082d694db\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"398fd32e1bb798b3\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"6d151bc2a35c4109\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"7aa5c57c6b0a9ad9\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"a268c54dca54b670\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"2d18a697c7cc87e7\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"64ab71de7dcacae1\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"a1c32a42231ee866\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"52d19a4f56d8f7be\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"bd0cc8a6b1771a84\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"283f27b7196ba5fa\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"d54062407a0fc1c8\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"1a7f71474da7575c\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"8fbb3c21605996a6\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"5228e1635cd44a5d\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"191f90fe1d1cd0a8\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"583761731f5d954a\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"17cbb354d3a6a0a2\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"9a96d6c9630e8d94\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"ebf1410eb687534b\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"c040c52a0ce520e4\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"feb96d28c7321fbc\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"92855acd6d062dd9\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"b0c3f9b67f2eb527\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"c26ea1e5727ae782\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"aa297208f4ca9a39\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b0809f3ac75afe08\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"291b486bcf00ce43\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c1c59d71ccd025d5\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"5166b656c5496b12\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"4f392fb41ea69644\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"5eaff9fc3a7d7b49\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"34cace15939aca7f\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"56e1fce1c77698cd\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"95d2aed0508ef178\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"c1f42ea808d9b517\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"42adbb613b31055b\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"d747a0ce4e121720\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"b3ba954ce38d1826\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"aa91cb903977067a\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"54d8de9db867d5a8\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"d516a45819977b62\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"799f977587a01ac5\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"d92c846785f4b8a2\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"98672c55fc29b755\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"42cda1c1f5984d44\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"4516569e9bd0b276\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"3b906da6b83da0a8\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"298efb9eca4327bc\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"a5f9dfede6315945\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"0d23ab85df54ee28\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"159108968a004121\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"e66efc36bf05695e\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"fbe57a0e5d46df8f\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"a9b057260257932d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"c7da356a93ca9ef0\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"2f3d30ed914f9a3e\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"8b405bb948bc0522\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"016fd5724eaa8504\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"1d68c60e4ee944bc\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"20c0eb9ec551aa40\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"8a7b1cfa8259db98\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"77830c1a45c1d9a9\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"6a540e1c344fa78d\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"ef1c91733aac7ffa\",\"/knowledge-medium/src/plugins/recents/index.js\":\"2d6259e7b9e055b9\",\"/knowledge-medium/src/plugins/recents/target.js\":\"7af971a475926708\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"b6aa8a89e00e75ee\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"6cf3457a667d335c\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"d6286d10ef13a2f9\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"d594f69be7342ae5\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"7e2798f328bc7957\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"aa3bae1b8a3ca472\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"8161ff0a88aa6542\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"fa45b889c0f3064d\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"8b1747ee00383394\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"e0a62a8d6baec6f4\",\"/knowledge-medium/src/plugins/references/index.js\":\"380907765e804302\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"7404315c199c5b82\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"e14ff0d3368299c3\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"2741c5e37ba1fc04\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"1251a0518393f272\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"989104a323258777\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"0003969abf4f84d4\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"c9bbcc195b3b115e\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"08c87e4262b42ae5\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"35a3b511cbf4c643\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"083c78e34a3809de\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"b8011975a5751e7d\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"e2a9ad3331692752\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"20e1920f9d06b005\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"110033359bd78a80\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"4d46688eb891a4a0\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"8e021ae268bafaf7\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"7c17b74d87078e1e\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"ad9722247133d953\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"45d0e84e27b05646\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"d1b99557536c14cf\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"8bbb2311cfd821fe\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"252c5c8a8074276e\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"ced3e6c8fb5f1516\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"ab545962bd2078a6\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"92c1bcb959f6620a\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"1d09a3756d7e37f7\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"b85c5c2d7f848d49\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"cffd24a07c97dd02\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"76ef3cc9ba594e22\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"b9ae442cb7d77ca9\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"aae81345df7810f1\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"467c5f95fa18a678\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"af2e634e78db7025\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"afd530bc1edc489f\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"b2ae544a8e7eb507\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"68710d4d4ada713e\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"67d568065e78bf28\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"308c207621aca0dd\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"355f45ef979bf5ae\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ce4f25c769bbe127\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"8f59d0b37d7d2e33\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"8f88c9cdc3f5cbfc\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"8a3a3ce05b3d1e14\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"2d4604f941578d71\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"073233c2f533c36a\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"840bf56a307b4aa7\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"3fe7f4b1e18530f3\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"f5da72a51557fad5\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"ed8fa89085a184fc\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"47dcabef7f589bf0\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"4a3cf7bb56e74e1d\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"b1c55992f36d149d\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"d58dd0282020fe77\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"c4bc40f7feb078e3\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"ce949473e0a9ba96\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"4ec334e07adae6dc\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"f8c2cf75d0beea32\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"8629f41647639714\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"ff253653cf7ced60\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"25e2d4814297c742\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"e215b7bd6ee1a8cb\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"e5784125bfeb5431\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"8102babd56c6e1e1\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"1672f1a9799f292f\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"1b9f77d23898ca5f\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"f2987ff5b1e5822d\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"74f64cbabd257220\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"4803d135a2b0505d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"0b509a831e74d5d7\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"b59e57c67ac36a3f\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"65218221d25495f0\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"737dbe036a01903e\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"5c1e5e1b7b9ea1f8\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4d4ec6117226af31\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"55b4f24dcc40e4dd\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"ec90abd30b51dc9e\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"5847f05b5d8b9933\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"2393e068213e5cbc\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"c6326f1f263ba73d\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"4848d309c0a1fbd3\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"8f37a24e298afcb3\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"a91844e3b388f53c\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"2fc5cd5a444092cd\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"0c8c0fc27686dc73\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"93d5e9983e74eafa\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"ce3b64581724bc1f\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"f404ebf882348f74\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"3bd73b75da8cddd0\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"336760e585b6a527\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"f741011452dee520\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"af626c616962e705\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"c696d9ddf7a6fe32\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"0a27ab84fdbb42de\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"976c8907bf838273\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"0daabe57c5c94388\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"408bfa483efef8e6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"0e1e41f29ed0a70a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"710b114dc58f34c9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"0dbfc2ea9ed276f2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"08cffaf9793baaa4\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"10f016aea7f6324e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"4c621809e3e426c1\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"87a47cf3b3ecb5f2\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"1d81572bfee2d68b\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"bd1ff9498034c383\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"4d503d9283bf1b1e\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"f94007368ff1180a\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"ca19ab6ee476c6a6\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"12b6e5a003762473\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"81955a86cc35702a\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"9f05a48b770f84fb\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"c4cbd3ed48cc70f7\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"25df7018b0dcc728\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"ccf7835771db4d3a\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"9e83db397f916019\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"1b9b05dbd0e5a3e2\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"f19f301e151ecee9\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"dd69b49dc852cd26\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"260be7dcbc67fa04\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"d182233579b729c5\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"13d8dc69f7438582\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"9a1b63e94eb84a99\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"2ec3ff42bd2fe15f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"96d5bbd6dea454de\",\"/knowledge-medium/src/plugins/tables/index.js\":\"1cd6fc286a9000b3\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"f30e44197767d9d7\",\"/knowledge-medium/src/plugins/tables/model.js\":\"f3c79c9dd01cec4d\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"8f7f5bc5b09408fd\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"a6eb1118e6c22009\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"b6f8038ab7f8f97f\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"2401fb29949b0da9\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"ee3128088e4a8039\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"ddb7fc2435210872\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"c372b968ceb2c894\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"fd79681f65a2bbf7\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"834a7beb69e0247e\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"da633422199ff534\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"b17f8fbb184180b9\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"6b1fbdb59afce760\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"b6da6dd9645cd5a9\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"0e10864a5d1a0f9f\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"5c61baea3c4a50cc\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"617acc90d5ca9f85\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"c7f2757b2baeb9de\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"29f24e47b35e0e29\",\"/knowledge-medium/src/plugins/todo/index.js\":\"e05e9161e5fb51aa\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"e0a5ad540cfbf279\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"435991c3074d9533\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"d75a604d235415f3\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"65dc3d097f2c0a19\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"9e32fc88b8ea7c1c\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"988cc9724dac5a4f\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"1ffd49f076d721ae\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"0a8afff6f294643c\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"6423d4c70ce41002\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"a0ee6af93b7a89be\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"2fac54b1f9788252\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"efb918e7be9432b7\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"f98c48f1721a2c1b\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"ac9c627264c66518\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"7791cb3db19166c7\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"89575ba1550738ab\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"237082e60c461997\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"09b89e09f54469b2\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"3bd248b5ea29889f\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"ccd3ff07abdbdb0e\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"98f3e7faffd8cdb5\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"40d8aa59749010dd\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"d2aed8098e191d9a\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"14115aeb21ddd5e2\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"b2b4e1db6d81ac93\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"9c59ae7c79dfec0b\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"4b818f25e7eec08e\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"2ca74a52785287c8\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"e37240f580cc405c\",\"/knowledge-medium/src/registerServiceWorker.js\":\"cd40eed67062805e\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"cc9931d95a975354\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"5cadb76636681313\",\"/knowledge-medium/src/services/authStorage.js\":\"66ccb0a11b5f4d55\",\"/knowledge-medium/src/services/powersync.js\":\"cbf81be7ba58998b\",\"/knowledge-medium/src/services/supabase.js\":\"b757657849227e4c\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"8ed5ba433559e6fd\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"e14349262c6e98da\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"6ae03d0c83f4e53e\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"30122a027c9e41b8\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"b5929ab6070fa849\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"d0c829001b8d917a\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"3409a141e9132b2b\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"12052ef60bd6c7d4\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"d655e70f6c6b8bee\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"9b1f6678cc74dff3\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"27934c318c02604d\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"e41eba335a3b9d9d\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"13ea2536cd0cf000\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"9d34be7865bffaf8\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"342ab74d20b891b3\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"3aa429f9092a2680\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"ee3e2d23fc195e5d\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"d90b2e78f523a206\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"73f19c7770da5a11\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"e40cc6dd2e64a112\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"12571ff3d694a18a\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"db282052948b5142\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"4e4b95cc91840e6a\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"938df036a72b50c7\",\"/knowledge-medium/src/shortcuts/types.js\":\"55d2c4965dae42d1\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"39848ee0ba347dc0\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"20a225240660bf5c\",\"/knowledge-medium/src/shortcuts/utils.js\":\"7accda372172a4b0\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"80446e77f9abb2ff\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"a570abd2a0a62b73\",\"/knowledge-medium/src/sync/byteTransform.js\":\"acbc17df56c78cf0\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"1a77bc0349aee5bb\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"642ae5d7597e03d5\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"ae4edccb0520be87\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"5fb2fd58d340233e\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"256b19af16611e28\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"a79101748fafbcc1\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"e14bb5e997fd29d1\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"58c9d44526c6535e\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"62519f79ae756de3\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"4869dd3b541d0529\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"ff960624554f02b2\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"88efe81f51fedcb6\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"ec1b7b0f568728b5\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b6716dd18ed59280\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"14840c8475457934\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"7a0e96ed45a53c03\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"22d60a5030c5dcde\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"996317a0ec596cb4\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"338c81895a4668d6\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"a3c4fbb3cdb101c7\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"c60a227050b56817\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"c433e8aba2f532ba\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"7a80c53fa82b189c\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"e78788691743ab5e\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"d9f43633e68e7442\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"86be2434ba42ffb4\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"f0f33c693c00e383\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"36c30b1cb47c561a\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"4d471f5ad1ed2daa\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"b1f3e3a6b319170d\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"d68e95d74e40bf26\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"071c95fc403cacb7\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"ade44fd494a06338\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"44a7eb202d322518\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"0cd066e9e5c45e54\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"5b5f69130c28a161\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"bef8f8bf8abdbaf2\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"892d47dc00202c06\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a634e435ce95fd6a\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"5015d256be58b0ed\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"409945f6c16ae891\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"de5521ba93db4bde\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"8ac904beb5a8f640\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"c2259a9f4d12a984\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"d73aa889ecddf6b0\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"afb9e93209c3af7f\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"b9c441e9b5b19ee9\",\"/knowledge-medium/src/sync/transform.js\":\"b34f910b9d64c9d8\",\"/knowledge-medium/src/themeBootDefaults.js\":\"1d048dcc0665bba8\",\"/knowledge-medium/src/types.js\":\"209a214ec3b217dc\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"84b8ab086c86578a\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"5c38e61d062afcac\",\"/knowledge-medium/src/utils/array.js\":\"f89974239a920aff\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"c9d33726bfbd5b04\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"75785156a536e04c\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"ad15cd61c42413a6\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"1f00acbc59ce8f43\",\"/knowledge-medium/src/utils/callbackSet.js\":\"72918d9f1b091b86\",\"/knowledge-medium/src/utils/clientId.js\":\"f669315d52c6672e\",\"/knowledge-medium/src/utils/codemirror.js\":\"8deb5f9e708c1f3e\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"2eb6239bbddfa60d\",\"/knowledge-medium/src/utils/copy.js\":\"887e12adea9b5c30\",\"/knowledge-medium/src/utils/crc32.js\":\"67804fc039a9028b\",\"/knowledge-medium/src/utils/dailyPage.js\":\"f3cd7ad9c81ca616\",\"/knowledge-medium/src/utils/dbForensics.js\":\"9b0a81a2c123776a\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"bf1d75d06f0641e6\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"fe60e8dad4c31d39\",\"/knowledge-medium/src/utils/dialogs.js\":\"3a0686815ee717fd\",\"/knowledge-medium/src/utils/dom.js\":\"b0dd3f513512e53d\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"0b7ce4c5747c9e62\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"a8c6cbb8dfcf322b\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"f13716a2ed920bc1\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"0ac48ba20eda8e31\",\"/knowledge-medium/src/utils/flipSlide.js\":\"26f82ce993126aa0\",\"/knowledge-medium/src/utils/fnv1a.js\":\"f67494e80c1022c5\",\"/knowledge-medium/src/utils/formatBytes.js\":\"0c749e11ce476eef\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"c06818ae36a7b577\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"bdb231eb12cebe80\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"b0a7dc9f5368ee3c\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"c81b9652d286b32b\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"622042724ab5f764\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"b2cb1d5403c1c1ea\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"a3297efb6fee2c48\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"208b14c13e55f908\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"ccf668de0ce3fd2e\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"6525c6d42f79cbcd\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"c1f649dc9ce9f10f\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"bb658cfe0e353cd2\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"49ff3864f437979d\",\"/knowledge-medium/src/utils/markdownParser.js\":\"9f7ea8b835d87028\",\"/knowledge-medium/src/utils/memoize.js\":\"de72e76ab0c3ceaa\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"ab7177ade8539b70\",\"/knowledge-medium/src/utils/nameList.js\":\"5fff6e0674032a41\",\"/knowledge-medium/src/utils/navigation.js\":\"61d9d89773c2e00d\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"16538d23cc219697\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"be0181c3a339afa6\",\"/knowledge-medium/src/utils/panelClearance.js\":\"01c35b662de13d75\",\"/knowledge-medium/src/utils/panelHistory.js\":\"2f670d710604f9cc\",\"/knowledge-medium/src/utils/panelLanes.js\":\"bba201734e53bf74\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"22efd68f49dc9e04\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"2aa3bf2189df728b\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"acc785db5cbedf98\",\"/knowledge-medium/src/utils/platform.js\":\"176b25ca5f5d5479\",\"/knowledge-medium/src/utils/pluralize.js\":\"192365e243f2bbfe\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"19566db9186cb056\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"3dda83c49a796422\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"0f9d51e2ce7b7fc0\",\"/knowledge-medium/src/utils/react.js\":\"f5fb0ccd0720db1d\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"d380f422447be158\",\"/knowledge-medium/src/utils/relativeDate.js\":\"2a1e58f4fddb9644\",\"/knowledge-medium/src/utils/relativeTime.js\":\"9852a141812650ef\",\"/knowledge-medium/src/utils/renderScope.js\":\"01b9bd31ee0db29b\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"bae94bfe668a457c\",\"/knowledge-medium/src/utils/routing.js\":\"2e3d3a945a77b88a\",\"/knowledge-medium/src/utils/safeMode.js\":\"492da0a515eade73\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"2881f701fe4763fe\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"c56e7e43788372a2\",\"/knowledge-medium/src/utils/selection.js\":\"e8cf728c602aab11\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"25cdccffa0081457\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"1ca1db4a22339ac8\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"a93f5886edbe96de\",\"/knowledge-medium/src/utils/state.js\":\"f74e87fe3bbb85e0\",\"/knowledge-medium/src/utils/string.js\":\"2e66d7b617408825\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"572c79f1682c0c4d\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"48c8c722d92fd3c4\",\"/knowledge-medium/src/utils/toast.js\":\"1d400f339b520f33\",\"/knowledge-medium/src/utils/toggleStore.js\":\"b74d66002e12b274\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"bebb163030783e4e\",\"/knowledge-medium/src/utils/userActivity.js\":\"4aa64917a2691ade\",\"/knowledge-medium/src/utils/viewTransition.js\":\"b7dfbc5bf22eb717\",\"/knowledge-medium/src/utils/viewport.js\":\"dda111a00ac9cd0b\",\"/knowledge-medium/src/utils/webLock.js\":\"7ecc8a062cbc3e50\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"0023ef4746dfae37\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"444596c5c192a57a\",\"/knowledge-medium/src/utils/zipArchive.js\":\"d464fd4541d9ec57\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"ee4d0e410e8bf39e\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"2eb0251f2a0e79aa\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"ddbba17d427c96ba\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"1af5eb2aa35ea5f8\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"312e5849c7387a2f\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"8939c8e7d707f225\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"eda7dd906a5dd3b9\",\"/knowledge-medium/src/vendor/react-dom.js\":\"958109a3c9046307\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"207bcc2e3a91420d\",\"/knowledge-medium/src/vendor/react.js\":\"3378fca3515432dd\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

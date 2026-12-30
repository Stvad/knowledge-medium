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
		buildId: "6f9d2e487578-e7c5c0ea",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"779868d49a4761c3\",\"/knowledge-medium/index.html\":\"779868d49a4761c3\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"bfa08b0b48fceb90\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-wnJ4qQX9.js\":\"7c77fbca66eaa45c\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"032a248b18ed1b13\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DMxQI5ka.js\":\"cc861c80c7d57ca5\",\"/knowledge-medium/chunks/FacadeVFS-DswVat8I.js\":\"ca7f407aac0bbcbb\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-BTYNRc_l.js\":\"f9850c33b06ceddc\",\"/knowledge-medium/chunks/MemoryVFS-_P26skk3.js\":\"193365135ee910d5\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BpvrhnKs.js\":\"c789c0ffafa87601\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-SVO_4UN5.js\":\"b8bea2924c23e954\",\"/knowledge-medium/chunks/Preview-CoVtLjAx.js\":\"c83ee3f83ced82fd\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-BJkJmu-4.js\":\"6e6085c45bd7c3a0\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BnzqTUiA.js\":\"8a0587743fc86da5\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CKItdjqR.js\":\"367747a1889eaea9\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-BreFQONF.js\":\"8c25cd2aac02e900\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BRdAA2GZ.js\":\"090f888ab88d1815\",\"/knowledge-medium/chunks/react-CPrsoB4L.js\":\"b8d8740460f001e1\",\"/knowledge-medium/chunks/react-CTTZFrnR.js\":\"8c85a2b3cc7d7b1a\",\"/knowledge-medium/chunks/react-Ctrsvh_z.js\":\"40079275f6ed2f17\",\"/knowledge-medium/chunks/react-DRz12Cco.js\":\"16720f6934283588\",\"/knowledge-medium/chunks/react-DlyF-KJQ.js\":\"36e3e69b5af7c5ac\",\"/knowledge-medium/chunks/react-KsPHUz0I.js\":\"f5d1a77b9d483606\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-Du5LTCLV.js\":\"a7b9da51cc3e4217\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BgA9vVH5.js\":\"6bc1f2f04b2bda66\",\"/knowledge-medium/chunks/react-dom-server.edge.production-ChM3RKuQ.js\":\"33e7f1eb1adcba06\",\"/knowledge-medium/chunks/react-mRAjRjVU.js\":\"0b40962968780632\",\"/knowledge-medium/chunks/server.browser-DHtw2y-1.js\":\"757b600c5f676dcc\",\"/knowledge-medium/chunks/textarea-B4A1WG9z.js\":\"c8e242b3778ff8e9\",\"/knowledge-medium/chunks/ui-BWmbm7ss.js\":\"999b66c78237f985\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"e4e9059e3515c9df\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"952dec7219b7fba3\",\"/knowledge-medium/src/appUpdate.js\":\"7c870e7e96bfabd0\",\"/knowledge-medium/src/appVersion.js\":\"47e305dc99b99c6f\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"34c7fcd1e7385414\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"e0e336f6e618ca16\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"ec8fb8d271199b1c\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"fff60f2d96319036\",\"/knowledge-medium/src/components/BlockComponent.js\":\"8560abdd574b939e\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"2b9757c81be8e461\",\"/knowledge-medium/src/components/BlockEditor.js\":\"92532ae43e7c5f4b\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"a6138324c6d9fe98\",\"/knowledge-medium/src/components/BlockProperties.js\":\"b1d087edfba43842\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"0de23e22f3e42df0\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"93d892824560c107\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"ee1e7080f08dc094\",\"/knowledge-medium/src/components/DividerHandle.js\":\"5a5dde888518b14b\",\"/knowledge-medium/src/components/DraftEditor.js\":\"9a3bd10edc97c364\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"4bdbbb24aa0e33d5\",\"/knowledge-medium/src/components/GutterPill.js\":\"ed00b1c0f2f480fc\",\"/knowledge-medium/src/components/Header.js\":\"f0ecef616cd7b0b5\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"7dadacb44dbb4dd4\",\"/knowledge-medium/src/components/Login.js\":\"f39978c98d49b95b\",\"/knowledge-medium/src/components/SourceReview.js\":\"219e10911a46cf10\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"dac5f2e8b270a26e\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"366b41a29e71e6f1\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"95086f9abdf73066\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"c6d2e878b0dbde57\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"d932637d4c849758\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"e22c0810eee67900\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"fde40b068d090c2b\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"3a94eafd872ef6f2\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"ed6df0d755cfa7c8\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"c5c549811eaa3df1\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"6e43d14ae258e5af\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"fc561d5ae6c7c41f\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"4b60c6f6af3c2676\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"f4c32b3c0a180be9\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"5ecd753086b6cea7\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"4106bfa72f1ed454\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"58cc355a1166dc7d\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"009c1db7f19f8a8b\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"bafe7587522cc8c9\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"8cfcd890870c65a5\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"578b71bb57eee870\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"a03c26e4596b67aa\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"fdcc65ec6f7647f1\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"4df27a98b509f06b\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"45919f6b08c0c35c\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"ea1e58577428a09b\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"130b141a3a08eaf1\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"cacdfb1118dc1040\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"5a95556fdae26f88\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"e3a5100f2b8f8fcf\",\"/knowledge-medium/src/components/references/DeepReference.js\":\"5a920e70b535674f\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"9243f305567b057b\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"719fa49f3e992556\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"c0441c378ef83c32\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"9557e448dfca152d\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"d8a37d7d89e8e2b7\",\"/knowledge-medium/src/components/references/shortBlockRef.js\":\"d4fd4e5652ede251\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"e25ccfefc6e76bb5\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"3f2242af4b33895f\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"5c605e8a820db0a7\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"65aed52004184f43\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"24e4e3ac665b8e14\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"22bdf6855d652c7d\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"2bc56b9a4cd8d8cc\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"9bebe9449fb562ad\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"b0d0a61e4eea89b1\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"cfaf8c047cf953d1\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"2ddb9e3ac9669dd1\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"978e01a0b324eb44\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"0f885bfa9ff3f6d5\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"508956ef5bb29c06\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"8fb695b65a32e41e\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"68e6db90de0403a5\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"5bdaec11c5fe9754\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"b5dccdbc8bb44b1d\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"0d7b3be71918a742\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"196c854b3a264280\",\"/knowledge-medium/src/components/saveTypedEdit.js\":\"a70159f2ea76c573\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"5657aad3e6d51795\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"448c29d0e7625375\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"81133f7b013e0e99\",\"/knowledge-medium/src/components/ui/button.js\":\"8d7f93b23e3f82b2\",\"/knowledge-medium/src/components/ui/card.js\":\"9f2959854032bfbe\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"203e1ea2daf442b0\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"4c621eb0ba87c417\",\"/knowledge-medium/src/components/ui/command.js\":\"2f13112924964e1c\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"2dc17cf73a7a850c\",\"/knowledge-medium/src/components/ui/dialog.js\":\"bd9a809841e2449a\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"9f02df151877b7e8\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"aa233b56fb9de530\",\"/knowledge-medium/src/components/ui/index.js\":\"d25359eb89697f61\",\"/knowledge-medium/src/components/ui/input.js\":\"921b17b1bff3101b\",\"/knowledge-medium/src/components/ui/kbd.js\":\"beab5ba609a5a2ed\",\"/knowledge-medium/src/components/ui/label.js\":\"b53c5a334ad50451\",\"/knowledge-medium/src/components/ui/textarea.js\":\"a5eee09a2fe338fc\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"f5e5a4a77d99c432\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"1debaa27c8a8f828\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"5d040537b66ddb2e\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"c3dd73079bce0812\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"89adfe462dcb3963\",\"/knowledge-medium/src/components/util/error.js\":\"42cfe9eb44a23914\",\"/knowledge-medium/src/components/util/lazyMountMemory.js\":\"76603795030a7cee\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"d92d95ebcdfd2caf\",\"/knowledge-medium/src/components/util/suspense.js\":\"55e750b450bb5185\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"c28ee0f2ba682bed\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"ad8f4a894bd8927d\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"cd59beb35ebd4645\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"a77ad096e3d4e254\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"65093c4ff8b46ba0\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"1cf514a0f2bb5f70\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"7c04dbc723e15abf\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"2e4b5dc22471c186\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"2db016e1d2df7585\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"e9f58bc7c63b1aea\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"e2b51c92ff984d78\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"2a4293a5a0a7e6dd\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"cce649f5acf09643\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"0c3b7f7376bf096a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"c881007602e1a198\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"4f68384c17e9d698\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"b0a01e9f6d7a0bda\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"bd4566e192c1df37\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"f039ee683233065f\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"2dfe17bde3860de6\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"5a20ae1f977a6912\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"5c253677ef0da175\",\"/knowledge-medium/src/context/block.js\":\"d31d4192374aec77\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"27aac2ca101f8a87\",\"/knowledge-medium/src/context/panelControls.js\":\"87fd45b026d0ce2c\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"ce3210f378bfa201\",\"/knowledge-medium/src/context/repo.js\":\"99b81ea45d6f4e43\",\"/knowledge-medium/src/data/aliasClaim.js\":\"0a8d88ee417576f0\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"42c3799f4fdbd9c2\",\"/knowledge-medium/src/data/api/blockData.js\":\"79acf849e8441df2\",\"/knowledge-medium/src/data/api/blockType.js\":\"47ebc9c1e936f171\",\"/knowledge-medium/src/data/api/changeScope.js\":\"8bc89f182967ac09\",\"/knowledge-medium/src/data/api/codecs.js\":\"1cb55cac406bd31c\",\"/knowledge-medium/src/data/api/derivedData.js\":\"22c4fc97fd612bd8\",\"/knowledge-medium/src/data/api/errors.js\":\"1da13b71e57beded\",\"/knowledge-medium/src/data/api/events.js\":\"f8985f12ee20578f\",\"/knowledge-medium/src/data/api/handle.js\":\"67c93265c25295fb\",\"/knowledge-medium/src/data/api/index.js\":\"be888b5e84993b89\",\"/knowledge-medium/src/data/api/mutator.js\":\"46010c624b065450\",\"/knowledge-medium/src/data/api/processor.js\":\"a2d57ba594f8f8bd\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"2a08dac824e94c96\",\"/knowledge-medium/src/data/api/query.js\":\"38f1734ab0b1417f\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"eb28a11b3c59e931\",\"/knowledge-medium/src/data/api/schema.js\":\"67c93265c25295fb\",\"/knowledge-medium/src/data/api/tx.js\":\"67c93265c25295fb\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"8a5441e4fd8719e7\",\"/knowledge-medium/src/data/api/user.js\":\"78d2031761375649\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"4087a54c71f98507\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"133dd5306c76a18e\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"81bf5ef6f52651e2\",\"/knowledge-medium/src/data/block.js\":\"2fc49888a48d8af2\",\"/knowledge-medium/src/data/blockCache.js\":\"6b5d4c40e4ea92dd\",\"/knowledge-medium/src/data/blockId.js\":\"3a7700d6ec676e8d\",\"/knowledge-medium/src/data/blockLiveness.js\":\"4610e059902ee0d7\",\"/knowledge-medium/src/data/blockMerge.js\":\"1466a1ee656f3f6f\",\"/knowledge-medium/src/data/blockSchema.js\":\"00062ed2f2aab655\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"4e33dc438a5552a4\",\"/knowledge-medium/src/data/blockTypes.js\":\"62f29fc04d96c677\",\"/knowledge-medium/src/data/childrenView.js\":\"42d36f3c2af511a4\",\"/knowledge-medium/src/data/clientContext.js\":\"8a9bbdc6e345f8cd\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"bbf98cd967d7c483\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"8da51883dd9a5dd9\",\"/knowledge-medium/src/data/derivedIds.js\":\"01173a7fab8969a6\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"1ff3184dea1245ea\",\"/knowledge-medium/src/data/facetBridge.js\":\"91a26de6de8eb35e\",\"/knowledge-medium/src/data/facets.js\":\"a5032f0597c0ba35\",\"/knowledge-medium/src/data/globalState.js\":\"cd5450234b05848c\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"dbb6f56b0e0ba9b7\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"14c39c188b25f9a0\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"72f51e23869dd734\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"bc6495dbbd73eac7\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"e19ddb585876538a\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"1fff0a4c2ea13d94\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"3866e55fb7265e0b\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"f6f1b8d0f44ad199\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"9175b41450afbd6f\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"18c61e67f85b660f\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"ce08155a907cbb8b\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"2316bad1248738b4\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"cb76e70d5a75a9c0\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"140f267a21b91209\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"1c4329b6a2ebd234\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"1529d623ab181d52\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"4b234256fba6c9da\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"c6be47b43f3df976\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"62c05cd50386228a\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"69e7cbe8f3aec617\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"4ca5a733ed61f5e5\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"fa3cad51e0ce3bb0\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"45000f32187de68f\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"a4221a6e736c4aac\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"a0c2cc6355e7d66a\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"9f6793be11d77a37\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"5e61a877ab460d83\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"f9fd0b67cb3e5503\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"d63da4256bb0a783\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"d3a5d514d38aa296\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"f69fe35da0774538\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"8a3a54ded526ea33\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"40e4bea85fc16469\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"1621021bf45d566b\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"598e1ab39ef4d8b8\",\"/knowledge-medium/src/data/internals/reapedSeatRows.js\":\"402532f47a505a01\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"323bffa96aa10331\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"5a7ad1cf13c24e80\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"41c9e76692e3cf8d\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"b51e439393b10178\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"e8e471cafd2de56a\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"82a86839e7b1820c\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"766169508e122dcd\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"260369183ea080e1\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"0dc532e96cfbc506\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"f5b8c115995a36a7\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"4d84bd44236943e4\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"0679b9209cdaa078\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"1bda8d09ed7e694b\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"362a1d9230ed659b\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"cf57716305e342d5\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"c566c67a7b4fbf8a\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"ee4fca2dfce773e2\",\"/knowledge-medium/src/data/invalidation.js\":\"5b82a172f8e59d45\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"b94dfd3fa3282db8\",\"/knowledge-medium/src/data/kernelPage.js\":\"af18e6d4209b51a6\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"3553943ba5d5c6aa\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"2d30772f73e7ecc6\",\"/knowledge-medium/src/data/localDbStorage.js\":\"6528aa874895098d\",\"/knowledge-medium/src/data/localDbVfs.js\":\"7cc10ee92c9d280f\",\"/knowledge-medium/src/data/localSchema.js\":\"809a3f1f9a459f37\",\"/knowledge-medium/src/data/maintenance.js\":\"cfda2ffeb7bda01f\",\"/knowledge-medium/src/data/mergeProperties.js\":\"f216e32ffdc08b20\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"cd3f635ee70f15d5\",\"/knowledge-medium/src/data/migrationsPage.js\":\"6df5f11835d4bc00\",\"/knowledge-medium/src/data/mutators.js\":\"64e0b7968860f8bd\",\"/knowledge-medium/src/data/openEditorState.js\":\"c72a946ba270cd67\",\"/knowledge-medium/src/data/orderKey.js\":\"257caae93d7276a9\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"8c5c4af55478d1db\",\"/knowledge-medium/src/data/outlineSurface.js\":\"90c6ff5f930b180a\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"4156340fbdf63c84\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"204a5516c232e12b\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"8064a2be6d5b801e\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"cd4a8862d3ef7605\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"71eeac67da3a887e\",\"/knowledge-medium/src/data/properties.js\":\"2a632dfbbe3be713\",\"/knowledge-medium/src/data/propertiesPage.js\":\"5581f229c97831a6\",\"/knowledge-medium/src/data/propertyChildren.js\":\"ccc71e316d60907c\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"034dc46758085337\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"dd0e519f3fda31ad\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"facb4ebb2661cc06\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"23d5ff6c8bc3bf60\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"d41f8c2cda81babc\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"3f21415fd50f43ec\",\"/knowledge-medium/src/data/propertySeeds.js\":\"4a87bf3672d3f5c7\",\"/knowledge-medium/src/data/recentsPage.js\":\"7b594ab9b7114417\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"76c8b1e74db6fa2a\",\"/knowledge-medium/src/data/referenceBlock.js\":\"bac367df98bc00f8\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"1d7cac404dad4f2e\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"8780e156fb1f6cc3\",\"/knowledge-medium/src/data/repo.js\":\"2d8048fb0aa27a9a\",\"/knowledge-medium/src/data/repoProvider.js\":\"b88f874d2cd3c37a\",\"/knowledge-medium/src/data/rowProperty.js\":\"1a0d4e70a259e466\",\"/knowledge-medium/src/data/searchFilter.js\":\"4b1a1fd0af5c0013\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"58632eb27056e8c6\",\"/knowledge-medium/src/data/stateBlocks.js\":\"8ebe6baa25b51361\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"e1b825e0170fa63c\",\"/knowledge-medium/src/data/structuralInsert.js\":\"a6f4e07b3026ce50\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"c73387be937c5992\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"daa105bdaa6cc6e5\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"c911eef12af836c0\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"1fde8b7fe855d0e6\",\"/knowledge-medium/src/data/targets.js\":\"a9006c9bf443ff46\",\"/knowledge-medium/src/data/typeColors.js\":\"d8760be42396b175\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"1ad92fa7a6e83c2f\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"331dabbbb0f11702\",\"/knowledge-medium/src/data/typeExtraction.js\":\"2e4d74b1eacf78fd\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"23423db647e57a8f\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"e46e2db430344af1\",\"/knowledge-medium/src/data/typeSeeds.js\":\"a809b89a25014859\",\"/knowledge-medium/src/data/typeTagger.js\":\"c496669f4712aea2\",\"/knowledge-medium/src/data/typedRecords.js\":\"d320f680bdc78b5e\",\"/knowledge-medium/src/data/typesPage.js\":\"4829567741993678\",\"/knowledge-medium/src/data/userPrefs.js\":\"8e37f0e0b5de0dde\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f764263f2733b0dd\",\"/knowledge-medium/src/data/userTypesService.js\":\"6d7ab6e0fd58ad1a\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"b3ef42ee35f8f1e2\",\"/knowledge-medium/src/data/visibleChildren.js\":\"33bba435a7d10c24\",\"/knowledge-medium/src/data/workspaceBinding.js\":\"e64840d832686ce9\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"331d9005fa6dbf46\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"6981c16f508d122b\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"aebf3c409b8ec39f\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"83fefb280252a72e\",\"/knowledge-medium/src/data/workspaces.js\":\"296f7e48e2d8b9d9\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"1228d7becdb644db\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"4f5205b71540bef9\",\"/knowledge-medium/src/editor/atTrigger.js\":\"1e0fcd91eb198d81\",\"/knowledge-medium/src/editor/autocomplete.js\":\"5b310e04c8942730\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"7ec8e690f14ec736\",\"/knowledge-medium/src/editor/contentFlush.js\":\"142bc25f0a202aaa\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"2f9b4feb11a917e1\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"38ce308b99985c38\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"b360a4a0a974f2b9\",\"/knowledge-medium/src/editor/insertImage.js\":\"55d2b1458e0192a5\",\"/knowledge-medium/src/editor/openReference.js\":\"c59694085b03d02a\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"99bd086d73720cd4\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"c059e263edf2f5d6\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"dafca3bac04dc781\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"12e5723f08ce7b75\",\"/knowledge-medium/src/editor/writeWithEditor.js\":\"5144623fe34dc7ed\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"ec5e5cc22cf9ab8a\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"20922f47d6dab0ac\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"15ca9a6f074e346e\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"e6ad030648e20f8e\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"e613e39f8a614660\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"54a649d6610383f2\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"363ca2393f1207f0\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"4c4a5b066f5d61d6\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"65fb55e1525923e2\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"205f0fab933fc501\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"bee82ca9fcdf8742\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"dcb05ce19b7e382a\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"8f47c9eb29919f21\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"30fce20961ddcbbe\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"198bdbbee7863da3\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"75292e6880752878\",\"/knowledge-medium/src/extensions/core.js\":\"c0ac51b47137f668\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"f94c29f191d30ec6\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"857f7eb773f3a8bd\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"52132971b711a74e\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"c5a8c60df6ee8e42\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"09b87a48e837a863\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"9ca6c37b5c5e908a\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"399ddbd6b4d42cb1\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"c2c68873368de4c3\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"f0ec26293f5302a8\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"91b3c7fed180c70c\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"47c3313682044ea3\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"c2cf1ec1dc092b44\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"ac23ae74c00b5920\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"892c5da070ab8aa6\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"b4a7c73ef3c50c88\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"46e87d5f610a8707\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"57985ff3ad3afb88\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"41ca9e112dd0f597\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"d5b3bf2d505123d3\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"afd3ef79639db787\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"034d4b5e9383f88d\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"15be45466b5d57cd\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"71e14d2262655335\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"33043a00460f0288\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"26210e86b3268fc2\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"10a7d05b4bd8e7e0\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"751d23dd5768528a\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"19cac0374abaedcd\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"fb90d0adf53bdcb6\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"c614b7932708b145\",\"/knowledge-medium/src/facets/facet.js\":\"c2313f3baee9365d\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"efe886bd6e1dcef0\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"dd537a71fb162073\",\"/knowledge-medium/src/facets/togglable.js\":\"469a09df561497be\",\"/knowledge-medium/src/facets/variantFacet.js\":\"f991504b74018fd0\",\"/knowledge-medium/src/facets/verbFacet.js\":\"f4faae6df277a740\",\"/knowledge-medium/src/hooks/block.js\":\"f90b3fed720f7a95\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"f807eabfb306b5fa\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"311d586ad1ee0f20\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"99cdaca1a35c1888\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"06bbdbc1ee143490\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"a3eb3ca5c7cb932b\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"faa7378cbcece14a\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"f4809454301b9d6d\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"d34f17a9f8010e19\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"ac273a0f1ecb6f1d\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"71ec5d007ed7f81f\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"a132041f602618b0\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"cd412c5d022c2a97\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"582174fcc01f03bb\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"be8d51781467590f\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"cdd229ccaaf266e0\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"69825cdf64b7453f\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"51f85919353712d7\",\"/knowledge-medium/src/lib/utils.js\":\"2e283356aeac2fe8\",\"/knowledge-medium/src/main.js\":\"dc32aba68ab84987\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"70e412562629dcf0\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"8820486daeab5b8f\",\"/knowledge-medium/src/markdown/context.js\":\"853528cc1f9cbc35\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"92ee61452f4e6675\",\"/knowledge-medium/src/markdown/extensions.js\":\"9c2e5e29c7219f7f\",\"/knowledge-medium/src/markdown/formatLimit.js\":\"4a6a0649e7c9566a\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"4c9116e7a600b806\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"f88e3b418a3129aa\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"47b09af9ee179165\",\"/knowledge-medium/src/minimal-editor.js\":\"520d9251ed3e26a3\",\"/knowledge-medium/src/paste/armedCut.js\":\"b60575a892059a7b\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"feeb260d2f72484a\",\"/knowledge-medium/src/paste/clipboard.js\":\"de73d8d4c39f3f3a\",\"/knowledge-medium/src/paste/decision.js\":\"d27dc99eb40c1447\",\"/knowledge-medium/src/paste/operations.js\":\"d473731908ee2b15\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"9c8af5489f9807b0\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"1fc560306da868ce\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"a222eee2fbd36a4d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"9979463bb8483872\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"2ba961ae6b1d1aac\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"99c01145fc6176fc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"d6f87b5aa5b68b58\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"9fa60739c909c9f8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"add7c1dbca65c02b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"0c1a81e014e76461\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"6670f48906150210\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e991f5c18b942d47\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"3c7e2ee5cfd69f3a\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ad9425a89c65958f\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"a7dc750a92822b89\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"fc3f878664ef4f92\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"7a06fdd2378ac8da\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"a39bb788f7a24d3d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"fb7f7b251550cd20\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"5bf9a4ee5939a8bf\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"0de914376cef2503\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"3722ba24cbd3504a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"87fd40e92d0018b4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"8312e7dd8fac5623\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"6aa2207bea0dc91f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"93dbcfbf01235a3a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"2a6753d7be056d63\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"692b7414cec6e5b8\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"7b34f257bdf68543\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"d2cebd0db45f7304\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"360090a1fd595445\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"1d481dadf04ca4f8\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"96db8ba659ac0fa1\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"581bb91cf8f33821\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"5a3fa815d650cbae\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"d9d8a999fea8e789\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"e671bd54b66cb9cc\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"cb2b217031d2da96\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"fc771fb3eeedbcc5\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"ce6b84bdee093698\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"d3e94350c55e20c0\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"67ff465cdb7ed6a4\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"128cb53fd371d672\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"7caa2552c4ea0dfa\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"6927d4850198b53d\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"990ea818669610d2\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"a873b36b7f39f0b1\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"09d0d5b5becf8ab6\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"56207558f47f0422\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"e336d1117c425b0a\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"856bb008acadd3e9\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"f29ba674314392ff\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"4f3224e8b49fc38e\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"e908cd89939f9f1d\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"edcbd66b1d0a5431\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"693bf680396357bd\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"b7e5c35006edfffe\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"50d88f41fe41a8cc\",\"/knowledge-medium/src/plugins/alias/index.js\":\"6700cb687c35d9f3\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"29ee24239a5ea52e\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"30fccabaf6a1633d\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"d45c2acd13d6369f\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"836e10d84cef5c16\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"97f45300414f2c01\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"fa5bf5583644a912\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"8694e5ae9272356b\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"724f9b20ca2c3506\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"cb66fb67b48c6f16\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"24b7429cac3e18a6\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"982b862a1e861a75\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"6cff6d7b1b83ff67\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"283dabb7d8ead472\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"220865313f2c8cd9\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"2239c3951c53a6cc\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"0f20abe8fe8624a0\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"25eb06a45a51aba2\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"b4a8c31d99d20860\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"7d6a2495a91d1de2\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"43a0c042a095620a\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"6eb404b16dd57711\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"4c45b6c8e2c29b05\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"cfcdd24b3b122e94\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"be1bdd80e7bf8e32\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"c3bef70cce7ff772\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"f21a25d6c54245b7\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"61fa20c18dc7a41b\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"7b167e6290140638\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"26be1a5fd1934bdf\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"f58f0cffccfbcd0d\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"984dffdb2e80e23b\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"4750bac72fc7de3a\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"48ed173df31d009c\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"bf43188eef71a469\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"7866de04a04f04c3\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"eb89beec6643926a\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"508cb864cc82131d\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"eb8761ed233893df\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"dacacc1fd45863ef\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a26ae0d04a7e27a5\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"beb3f474588432a2\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"e21711dc17218c77\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"a13e7a14d06a11b3\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"89980c3bf0df1b34\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"a26316856ea067a8\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"668d4363a52b699e\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"c1870e6a2e472baa\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"ac590d7e77279dfc\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"7fe486d4b0133c3a\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"b34ee9bae2759ed8\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"d0a46bd6a60cb11f\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"15141f6f0b73c291\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"d3c2ec96b47ed812\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d122e0a4171d2641\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"43c4a26dae705224\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"8d50041e32352ae2\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"e3c6309528956a41\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"d441559ef8ab6e9b\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"99be90b23280f8ad\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"5fb43ed2300d7b12\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"3887634d64719307\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"906b0986355be633\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"49a712e916060243\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"85023bee232e0296\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"12c1da038d7c0bb2\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"3ed9accd53138a72\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"64f1795a1a239703\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"002680de5e4a4109\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"46b8950407d9ab7c\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"cf30e43be35cec6b\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"7fa7c11b0e30690d\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"25841162080b6648\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"0416a6f2941b58cd\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"15a9a34d3e0ac1b0\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"6a138d6df0670128\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"91c15a77b59346f4\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"c12fd7d8456004eb\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"59c197c4782fdabd\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"5d4391bbdd2b264c\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"83d5c297058fd832\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"f77e285743ee178e\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"dec02c19f52310da\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"1fc84447768133f2\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"c4407dc71ee8f286\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"59f58f5abc81ffa5\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"4412510222510aaa\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"824bdb13d7a171c4\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"5c524a8db4c5b48f\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"2af3b17f6aec2a95\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"180d9e5f3777627b\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"90027462d30c9dbf\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"2b2441a76559bc4c\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8fa7be591b8fe1c6\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"7ec3d399b760ce9c\",\"/knowledge-medium/src/plugins/backlinks/LazyBlockEntryList.js\":\"94a75e1b8891fea0\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"06c3c2c7a8033be5\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"8f2523cd6b4f2dc8\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"192646e5fc4a2da2\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"7fe7686bef769acb\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"7c0c740d8ba75e09\",\"/knowledge-medium/src/plugins/backlinks/entryPlacement.js\":\"505cf2e04084ddc8\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"7a0cf5cd8b002b53\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"7a2c29f32ddf2fc3\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"7995a72d77450c1a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"5ae9fd1e1aee2918\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"7140104d9fecf3e0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"d2ecf0a4a6cc8e14\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"4b1c7dd004985803\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"df4e5c968702719c\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"b3eae86c16f27903\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"e6763ba906f5a0f5\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"da6649ba88b6512d\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"9df8c684c6481500\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"179a5dca292e88f2\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"b813f42b914faca1\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"bf856f21644546e6\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"98a7024ca7b0e4ff\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"4de4f2122ed6c00f\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"d1fc26685ad58682\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"fbb90a8f84dbf4bf\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"c733f6e453046dfa\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"cdaa2b2e31eb85f8\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"edf70ab593d16511\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"f99d0e4efbec5166\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"779b54a16330a419\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"5561bb8c74441706\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"c0eec6aa9925c247\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"71869780177f6fa4\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"724f6bc82e8177d2\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"ba2b44133c5d770c\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"4dcb029f5fe99b4e\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"cc0615031d2be398\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"e61c74be133aaf82\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"ef70b14aad353017\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"7ebc7ffcc8b25af2\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"f0c0ecb5dfd08cf8\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"6342232e453a5daf\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"5bd631010e9263c4\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"211919459559c9d1\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"4b65ac15da8683df\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"f22243e77e6eacfa\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"e9e24ce8c12ffed2\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"343d3247eef609df\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"dc12291e8be079c2\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"2d7e23e7f5ce1168\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"535e0dfc28b8f3c6\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"e437be1cfbf87ee0\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"fd835098a4f3d9f6\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"a468a8f3d1d20dd4\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"38073619e556aa8b\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"8b5256682a69fb8a\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"98f302a8c62c6d4a\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"9458d24134ec29d6\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"9467fff2bc272e6d\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"1252ee8df10999e7\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"ecbf192b252d1ea4\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"5610f483080f5b1d\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"8e7f5a4a7ac4992a\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"20ebe7c4ec78665f\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"fc9570b88a787b46\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"3a5be18e6a8e87fe\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"b50c30a445430fc3\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"3a2d96d8e842862f\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"f9ec212cb44359a9\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"688ace0f35066dbb\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"a0ef3114ccb285a2\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"6bb160f577ef05dd\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"d75d3418b80bac22\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"b933017c56a9cc05\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"1d365d969f5e4e76\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"7d2bdddde6af6752\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"62e399643eeccd84\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"1c4de292b15f8ab4\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"ca74dc086a631ab9\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"7715611de5fb6e04\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"6d6548599e32df08\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"7399dbb795d48f14\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"726fea1fb4f34771\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"b36a6ba76fb97e48\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"b8ab4e74cdbe3987\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"e384c6b9b368ca91\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"603a24fa44d4cac7\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"85496e8c42b2fb6a\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"6832b11548ec3bb0\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"991efe6e508304c3\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"7b49416c6eda1b03\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"f1e0c210586bc56f\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"b8af8c1fce00a377\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"887e4a1e4289a22c\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"2c45b380e85816da\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"cd82cd469b29f4ca\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"aecc25e26154299b\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"5b67ca60d28a9ee0\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"493ad18a20c7c7a7\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"408fb1dba39df6e4\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"57179621b6b6d32b\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"c669acd439314c18\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"c1ae2538840492b7\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"333d7fd93bce8388\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"7e794f53cc941f9d\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"cb89d38cee1c7c0c\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"36e4980e2df6c8fd\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"67ae66214ef36454\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"45911ad2bdc30cfa\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"bd7ae3607d2ea98b\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"1572adb9e629d2a5\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"0199fdb74d57f02f\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"9fb5b41636123ada\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"35686c32320a7d0a\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"5dcf7d457a6964b8\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"45000a41b2c84db4\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"0d40915580361dbf\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"385a39c94c9c396e\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"8048692d3d6a0117\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"a67829225edf4544\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"a582c945fd1ad97a\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"eaa76ae33ec342ed\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"929f49661a1265a5\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"04120a19ae1aacf8\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"69178c3afd71c854\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"c06f8038757edf20\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"4e352328f80bfbea\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"947c6f21a30b1c71\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"f30748687c706ce5\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"7fea02da86d497b1\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"0fcbddc4e3fb43cc\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"056e1e720a773453\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"a5f37bb4767ca097\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"ea61916b6e308c93\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"752e4bb0668bd659\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"14f6a8e94eac0b93\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"78505411fa380a90\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"5d68a9ab072dd3bc\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"225664a9af09aea5\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"7d68548df7e6b86d\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"d629845191b940e1\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"2abaaeb98b99699c\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"d8e55ee09b860f0d\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"688f28e8128c665f\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"b0df16a4da80ef63\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"bbfa51f36c735d8e\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"797383c18a62f764\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"7c339d8331252923\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"d7ff5652c135bf0a\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"73e195f10d369899\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"9d02324f9978cd72\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"ab2f41b4eed4f67e\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"afe1eba21f8c12e3\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"867e1c3b18d627b8\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"445a894eed1c2bee\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"04f1dfe505423eef\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"be039e9522bdd8f0\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"0987f53441aae141\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"0e63285decd1b9b5\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"ae33b597e65d0905\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"ae2f0c4b2c1abe82\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"59d00e44d34f8f4e\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"41a28446a9336da8\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"5fc43b4af7c2564f\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"92b8779efe167c01\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"8c94c1d6ef9fff2f\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"5eeff529c64e6f2e\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"6234bf96e1867a00\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"56a0e2cfd3f69956\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"833b1721e9f2b3cc\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"d5c049dad3d90dcc\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"7e84ce0928a7127e\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"a025e2a65dce561f\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"f1324a77fd99498f\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"d4e929b1c6768069\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"f07c3debd037e60d\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"aece7370a43d0bf9\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"f49a71489ed1b10d\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"4a9fd38f69659b4c\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"25c5f2e52218946e\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"8288d55bb69001e8\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"a6450c2658b9d8fc\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"1b4adf96b1ebc93c\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"3d56ea33f12ef278\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"9eb6ccf0d5447326\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"ee37b7feafe2da22\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"fab02f3ca14df9d1\",\"/knowledge-medium/src/plugins/geo/index.js\":\"545830f087e6900a\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"871e2d8ce6b141e4\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"b2974ac8fc8c207f\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"3a2d60d21175ff68\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"b6b0af185fdb8310\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"248217a6cdd8bd43\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"a8998a944b2db01a\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"a199cecacebe5c1b\",\"/knowledge-medium/src/plugins/geo/query.js\":\"52ae277354110c38\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"6e861d603f168039\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"240fdccd7b9a25ea\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"9dded5ba683ad089\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"89a5cd1f02563dc1\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"581ec8c6bd942367\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"5096ed26f933d0fb\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"262a70143188e37c\",\"/knowledge-medium/src/plugins/grouped-backlinks/excludedPatterns.js\":\"3b598eb5c4e82cab\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"6bbdbdc7d28cf99b\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"94b8bf8aea5238ee\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"a2fe4cc522aec5b4\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"cbd0aa9418607dc9\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"405bf2e05ee52f91\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"aab3503489918392\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"907c1f077959c021\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"62610a43e0eeef8c\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"31bdec271887eb63\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"070876756d3f4ff9\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"ecb7fd41632e91c0\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"957c09c21270ab94\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"07b8cbc9e79ad18d\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"baa43e7cc03afa19\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"6e4739b60eb544c4\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"84a1f77a87d46aa6\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"dd9c79ab97c0c054\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"6ba27c4146e6bf21\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"cb396de01aec12b2\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"411bcaea1b3f7284\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"b842b1ddec73521b\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"17528c5d444f2af9\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"02e78bc4f516a90e\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"25d6e9823c2194a9\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"463baa342e174df7\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"67c0601ad9ed16e5\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"bcf0b4210ac32853\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"5a6f379478280b18\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"5803d79a61441fb9\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"cb5bb63765cf8025\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"ad60959eaa3ed48c\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"f6a408b8748ad65c\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"b2e2ab9f10814268\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"a18c0bcf7d958ddc\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"9255e2638412eaa6\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"db870f013290cf81\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"1ec362734a70d917\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"e13f9611219ca0a9\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"9ebf98d2db7baaac\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"1b83c629a1107917\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"06be20455c7c2ccb\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"e0b22fb82dd8976e\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"ccaf11238cef35dc\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"099a2ce4ef262592\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"90f719a970f8210c\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"f4436798f093b5ea\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"af50abc1b49dd99e\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"cd85eadc993a2678\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"0acfd0b7f31937a1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"2a55f646927157d1\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"94a9a3f74e982858\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"6276ed04f59577a4\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"00bc4337452e88e2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"87f4aa472e6937f3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"ecfbd38c915a147a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"9cda2f91a3b088f2\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"e10e7f3091e23ac9\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"ead1239e513f3f30\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"055597234dfe8f98\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"8bb7e42f80db9273\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"3c975d6ef8020861\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"5cd809966469a898\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"229347837c587155\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"20ddeb5abd1de067\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"ead00f2eeeb284cc\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"053ff59678720ff8\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"d9bb256f9f114c85\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"1244f170918fbb67\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"72d4dd7874ae4e3c\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"872f48bae7528d4a\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"f7935a83f78a997f\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"67d062a01c11fbce\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"abdbdd3544e61a70\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"e94b67fd5460ce9a\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"100c10624ab0d077\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"9e60cb18b506ddbe\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"d053b9ddc7821c39\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"004707a7c82601df\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"b59864d69b7b7ded\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"bb161a0863bb74ae\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"19f093b6ee4be7cc\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"26b321855077d2af\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"df2eecafd598202a\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"f168064f4aa84552\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"6db13379db563298\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"133b6a9ec45e7f96\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"6e1a2d16826ab934\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"b321febb7322c238\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"10a183c6b7cb8b5d\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"4f156c0544a14e4b\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"a3e3d98081015939\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"1108ba145f89d843\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"293f1d6807df407d\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"cf898ab3d8baef38\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"acc38fceb2c7f6f2\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"c445ba44f039f762\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"d27ac826106b5d1a\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"ff2c40f8e6cd5a2f\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"395bbca550f8e3fe\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"931ec675aa44ec69\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"168b6518269c20c2\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"30f1afe68a2176cb\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"b068457b7b8cee93\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"a5e047aa27235dbc\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"938b9506e35f7cca\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"4a27784abf9ac6a2\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"46c39b0a912ef051\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"43eda70a1eb9b7c7\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"a0e243b94914c68c\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"9e8b6f80cc08a461\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"ba820006e641de33\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"84f003bf2a519c3b\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"0e42da260648398e\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"e724ec89ae7656e3\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"1dde6c4a3f98efa8\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"47a718668ac7c8dc\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"e0530cdda54fc214\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"81f0a54e6879c275\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"fe3671807be392f3\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"c58b48173c4b5f9d\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"9ffa13870460fffa\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"74ba1c47fd8c1ff2\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"ffa266d35e05632f\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"6f5fa5ac38574e6d\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"199edc127535adb6\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"7fa6f7a1055d1a50\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"ef5c54528782a30e\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"93a046fa7879decd\",\"/knowledge-medium/src/plugins/recents/index.js\":\"cb74e120d5f0e79a\",\"/knowledge-medium/src/plugins/recents/target.js\":\"908be54dd1f54e11\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"ac8a212a14a8129a\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"818e6b887270041e\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"da14358c88b545a0\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"a98bb3d2bf93482f\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"23051608a1ec4282\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"fb87f2188d107bcb\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"be1f3af9b6d597af\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"5f327d98f1b0fcbe\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"a49dfb1425490b36\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"fae17bb902623100\",\"/knowledge-medium/src/plugins/references/index.js\":\"ab0be014a7d9e6ae\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"55c7d56242fb4e6b\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"6f72309de4d45370\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"820af6eebb0a4be9\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"ac0345a137214867\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"2713cecad57e8218\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"62577e9ac43ec927\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"8af8dda3e42dca6c\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"3616c49c232f2fc6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"f3529cd67d1d6b3a\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"19c51869802d2cb2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"9a7ed4bd1972054b\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"7073000a4c5706ec\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"1cd833af074caeac\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"b7bc3dde803d921d\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"417912e0e49aec66\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"bc84f5b052aec9ca\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"0a66b3e8f50e1e16\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"c2161da1831d41ea\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"1ad6ce9408f987b6\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"075fd9d4cc8700c2\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"fef44d0834e1ccd6\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"67995b83a46fb573\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"216113c8d762b8d0\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"b8148cc247feb40a\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"ec23edd35a9e2d92\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"6ca5a2f75913d317\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"535b9d3120c89038\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"ccaeba0ddf8b4620\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"40d90d2ce05c9bcf\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"fa233456f5c82683\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"233d68f5553c99ee\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"2f76d6d7cd1c369c\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"a8152ee594405f24\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"4485292127007325\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"f1f0d86f6933e527\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"516d4842d28d13f1\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"826092299df6841f\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"ce45b88fa6a82326\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"06b8f8485cfdb998\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"65ba1967d11ff930\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"f7251ea674c89fd9\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"5b8473a5b2e6b1cc\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"f9b589572f03ce4c\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"c55d50cac6124f78\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"0e962367e916250a\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"e38297dba92bdc97\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"fe9b2821c8251c83\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"5feb0d3a13970d48\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"6d504923617774be\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"15bbd2864eaa7496\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"604522fdb979307b\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"ae05fa6c7c1188fd\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"a4c442c9e800f0e3\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"58b55474cfe5e728\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"a0e80033076a1eb4\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"50a516875f71e2b7\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"edc0782df9cf7978\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"497a8b0271221caf\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"99b41a1bf640fe07\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"6508e1122070cc21\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"606b797d4298eacc\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"f8e60d3212f5c39c\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"987719c21aae2c3d\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"afc871a636075cf6\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"09e47b977aa1eebb\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"f5fd201bacb9f827\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"cbe1df42aac9fd24\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"603541093d17266a\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"a58c28fc82a9e88b\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"5ac7b497f49dd8b3\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4c28a8e60d26027d\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f6dcbc9fe2a20808\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"49c5321e2783afb3\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"335003c9e689e80c\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"ab41805e363c0293\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"b0cc0143f948e419\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"9614a97705f606e0\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"efb1638a7f8a7aea\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"1d659a5ea99d0302\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"a983bc13fa3ba7b5\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"5240f0621a538597\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"bdb2f6e33d981baf\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"b02196ce82146a17\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"3c34655b03ec6bb9\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"43eb05c12d7a1c74\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"eb1b1893a718315f\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"c4eca240add5bc68\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"821e207df354c4af\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"b2c2ab4f2729e91d\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"b9a8d532a19c1d25\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"7f54b424b92043a3\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"96cb1206684c090d\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"38fe70372d245c70\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"b5bf6a746388525e\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"98a774ec255919a6\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"e3f6b5b46ba0fc9c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"b8bdb58b3bdddb94\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"c0359926a37e1b99\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"3c6c4f643bea5b7c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"ee82e67a0d878d46\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"22f89f5d3208c419\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"4868856f928074db\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"e35ceafb6340640a\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"940282c64900cb68\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"d1dca1ec5aae0b02\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"31a95e4f9d299ed0\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"5d081a1b90057788\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"c9d61ceba185c4af\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"f707dd30cf47b868\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"51b6b49ebce14667\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"82d92d903f0ce9d8\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"9d02024045bc180d\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"6b75151b95eecb87\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"5b3309583013cfc5\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"fd03c658d096575a\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"e300c740dc069aa7\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"57f659ae68fef0ff\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"042920bb2dd4187a\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"fe5312aa6821c9fc\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"ce369c35bee23af7\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"bc9bc37b85f64769\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"aa63c80e60074998\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"06e1a619dba0fb9f\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"efcaadf78b3ba310\",\"/knowledge-medium/src/plugins/tables/index.js\":\"78ed443efdfe1b8e\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"9993a0e51679c81c\",\"/knowledge-medium/src/plugins/tables/model.js\":\"2622d2abe9a1a04a\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"aadd8de91f16fa5f\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"bdc9727c6950d624\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"bbc2749e3c80eddd\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"24b25f1319e8f989\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"432e1375abcffb96\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"432d1af9aba7571c\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"43baa914d37263cb\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"a84b1ec3258678c6\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"eb97b13f84329442\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"6f4577d6efef0506\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"dc731b49880a7b47\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"a89ebe47011d8c58\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"023051a605ee7302\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"69e33ca31afa8fd4\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"ee9903c4a44dba14\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"c50fc4a93b6707cf\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"dfc44c6e5f06a0de\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"23853928cb9c7f86\",\"/knowledge-medium/src/plugins/todo/index.js\":\"3d1b1c31869ffde6\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"f54b73aa2d051e8f\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"fcc186d2e52f5cfc\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"1aad1ee9ffb61b04\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"79a4695c7df2071d\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"45ad161f4c0f9b4f\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"7222461e91ddc950\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"fb31c5afa35b6041\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"f51339489d963c3e\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"af921f92bb774501\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"4ee93e01c97f54db\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"183fa1cc72d3733f\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"934d9c8c9a90faa6\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"9ffef3f6703246c1\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"9f67ba3d74059428\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"fc8274b4285e6874\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"176989b81741571c\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"bdd122cfd6bcc707\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"3dbd02378ac1bbdb\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"5731a0289c5c4d0b\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"6d833bc6b810bf9a\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"dfb820e9c36aeaa4\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"22e425cf2b18240c\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"1ae566090eacafea\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"0b5b5c0f1688e983\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"0a81b33293ddbabb\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"ea70631a82fb7215\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"a4df5217e5a45536\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"66bc27b27831b05f\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"a3c458577ae24050\",\"/knowledge-medium/src/registerServiceWorker.js\":\"94bb86110b449f16\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"e1a9cc8b1e34c57a\",\"/knowledge-medium/src/services/accountSession.js\":\"c5d999d580995762\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"1e562f4f31b7a81f\",\"/knowledge-medium/src/services/authStorage.js\":\"a2d1b02e92299616\",\"/knowledge-medium/src/services/powersync.js\":\"96a7cbb2731b61d6\",\"/knowledge-medium/src/services/supabase.js\":\"8df5cda57d00c23e\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"dcfa6fe291013b21\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"5a612ae0903554e0\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"952891238759357d\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"4777ccd4690f0d2e\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"1230893b173f77f1\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"adfae05d90c63aa9\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"0573127ab095bf11\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"42ea11ce4cd4d132\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"d551d1bbdbbf3b88\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"e528c5ea1c6cae44\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"437f52c1e4d3cc6f\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"37d0f13ee00f53d7\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"def78fc629b9f509\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"73f2e58099838ae4\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"05539e99eb99dee9\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"188372e7359f7bd3\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"049dd632c9e3b07b\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"6914b035ac270554\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"089fd69e09b05c32\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"240454252eccb34c\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"5bf33c21e928d90f\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"9c5dcfa9e7f6cff4\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"d47da4ec642fa27c\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"caf10e6019cbe806\",\"/knowledge-medium/src/shortcuts/types.js\":\"46523bbab9db0121\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"fa1af12957428c18\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"9b2e2ab94b140bd2\",\"/knowledge-medium/src/shortcuts/utils.js\":\"9070ee9c46e7794a\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"d25fd5cb676f8a1f\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"a7aaf03119884f9e\",\"/knowledge-medium/src/sync/byteTransform.js\":\"cf61e3d1c4819b85\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"4d3f37ccfd9ff3df\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"d9bacb567d6d762c\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"253d42315842bb71\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"75f7b309d8d3c720\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"692fa24a53de144c\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"d435b18449d641a0\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"cf484f850077c12b\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"b98a82b5ebbcff6c\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"e7ea7abd7484a5d1\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"3c015e4b585347d8\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"79d3a60d52968b27\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"42b475162fab1d9a\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"c4895eb1ceb862b1\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"5dee69f17340ef60\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"bdbfd659750a6a75\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"2518edab7151d46a\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"05e6f52fbaeb7095\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"d0e0baebc955d901\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"c35d3cde01981ed7\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"a12b21403dcbf513\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"072920fd12ddb51d\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"8b0f6c5057e52c57\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"1e3f85c4781aa492\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"4b85b3343c49eab8\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"b1aa6098cff76631\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"1be35171c44d48a8\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"8dded3f0d0f5c780\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"801545eed6bcea44\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"63ffbd5565d1893c\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"a09e6ee99f65df46\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"4d682c4640b157f7\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"4e8f5ee5913a0536\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"31fddd2380f3ba7f\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"3d3234cb0f98be2f\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"c902e01bf120eacb\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"fb4c7c9203b67806\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"ca9c60e93f7267f7\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"df9eda571e0e9b4c\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"8c66d8707f5bf2ba\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"5823584afa96a8bd\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"80962c218e243008\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"9ab582584716dd63\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"bb18edf83f80c1e7\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"1745f9ef91463870\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"16ba176e0d63768f\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"347f6db5b0787d1e\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"618cdf7e2166f75a\",\"/knowledge-medium/src/sync/transform.js\":\"28f22f57ffb4199b\",\"/knowledge-medium/src/themeBootDefaults.js\":\"91f397e037b03208\",\"/knowledge-medium/src/types.js\":\"dde557fab143bc23\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"62a44fd7b2bbcc61\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"47fa7853040d8ad3\",\"/knowledge-medium/src/utils/array.js\":\"ac95edb4c75a7fa6\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"e3d6bb78aff9e214\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"c1e8144f24805a9c\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"119a7eb24d34e6f7\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"8d146a06fa23603c\",\"/knowledge-medium/src/utils/callbackSet.js\":\"ef23022b033eaa49\",\"/knowledge-medium/src/utils/clientId.js\":\"1cb255e660c7ccb7\",\"/knowledge-medium/src/utils/codemirror.js\":\"13e2c51f9c6f80e6\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"4fb6b89c0f2f3a44\",\"/knowledge-medium/src/utils/copy.js\":\"a9a78bcdd629e839\",\"/knowledge-medium/src/utils/crc32.js\":\"fa3a1fee637b4352\",\"/knowledge-medium/src/utils/dailyPage.js\":\"e18b1e81959c5674\",\"/knowledge-medium/src/utils/dbForensics.js\":\"837c351d5eb0f928\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"c31e88f98bc240c9\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"042696e6ede9abdd\",\"/knowledge-medium/src/utils/dialogs.js\":\"01fa29f74638266c\",\"/knowledge-medium/src/utils/dom.js\":\"08b384440f3b8902\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"ae309b9e4881c131\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"080fb5804d5cb4d9\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"2777b85e42a0bfc1\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"c765871756798150\",\"/knowledge-medium/src/utils/flipSlide.js\":\"b37c38f703ff57e4\",\"/knowledge-medium/src/utils/fnv1a.js\":\"bcf4a5f004f40a60\",\"/knowledge-medium/src/utils/formatBytes.js\":\"dd7e3562d407fb44\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"1f9ae040ce01bfa5\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"b376cd1565facb39\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"8b2e60193b0de85a\",\"/knowledge-medium/src/utils/importFile.js\":\"1e2d29401fef5f64\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"04bf86a0b3740af0\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"912cf328cf567ea0\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"abd312b1bb3efe11\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"e6c6926e7a2d6f7e\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"ecb90d808615f14b\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"6bf9025214c0835d\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"3eb35ddd5317985c\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"a2eadd5e14606e28\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"c3b48be1299b0b02\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"601a73756b35bd05\",\"/knowledge-medium/src/utils/markdownParser.js\":\"2c4867096a53f2f2\",\"/knowledge-medium/src/utils/memoize.js\":\"6aaa17db317228f6\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"4e769ecdb19a9c6e\",\"/knowledge-medium/src/utils/nameList.js\":\"7f7d8126619be83b\",\"/knowledge-medium/src/utils/navigation.js\":\"c089dac5a4f6e7d8\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"1d5caaf620628f57\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"7ea5fc431361b1af\",\"/knowledge-medium/src/utils/panelClearance.js\":\"3fb328cc865a1fc3\",\"/knowledge-medium/src/utils/panelHistory.js\":\"d73fc6cc5c49d262\",\"/knowledge-medium/src/utils/panelLanes.js\":\"b03f4772c77c7577\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"be443783c01830a5\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f332e5ed907a5e81\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"bffaf534486a5a19\",\"/knowledge-medium/src/utils/platform.js\":\"3835a047ba59198e\",\"/knowledge-medium/src/utils/pluralize.js\":\"175b5738e735c859\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"392ed03ef08d94d0\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"e40c459144a3d241\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"0cd8e11f3e34225d\",\"/knowledge-medium/src/utils/react.js\":\"303c056b539cbf72\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"82a321ca4d8bbcab\",\"/knowledge-medium/src/utils/relativeDate.js\":\"68baf05ac942629c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"f8c57f1e8ceb93b4\",\"/knowledge-medium/src/utils/renderScope.js\":\"94c25b1a04421fc6\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"42649e7b5da66c03\",\"/knowledge-medium/src/utils/routing.js\":\"0e78af4bd64eba08\",\"/knowledge-medium/src/utils/safeMode.js\":\"cef363a137cb18a9\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"b62803c52dd36a88\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"3c883df0817254eb\",\"/knowledge-medium/src/utils/selection.js\":\"5bec06ba45427649\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"976e789f3b340883\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"8beba43d16d2c3c0\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"b14be027fd343522\",\"/knowledge-medium/src/utils/state.js\":\"eaf5ece8d53bfd63\",\"/knowledge-medium/src/utils/string.js\":\"50de0bb8387fbe9d\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"bc45770baa7ab37a\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"02ca3f95628d126b\",\"/knowledge-medium/src/utils/toast.js\":\"65f3e777e74047ab\",\"/knowledge-medium/src/utils/toggleStore.js\":\"4c5ed253f0014e38\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"32c892eb5e263c49\",\"/knowledge-medium/src/utils/userActivity.js\":\"40ff837cce3ace7d\",\"/knowledge-medium/src/utils/viewTransition.js\":\"c3bd624e3ac06985\",\"/knowledge-medium/src/utils/viewport.js\":\"1a80293da82dea62\",\"/knowledge-medium/src/utils/webLock.js\":\"fc9a72423e3038a5\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"c1df2b8b1ecf739c\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"87271a1f1b906084\",\"/knowledge-medium/src/utils/zipArchive.js\":\"01e6375b9c2549c1\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"a4092ffc1bf0658b\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"4df161c5549482b6\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"9a1cc7692d8f0333\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"17af61e581f5e7b6\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"d591ff1b814ac0c6\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"abde734ba4b6da70\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"ebfaf93850d9dd2a\",\"/knowledge-medium/src/vendor/react-dom.js\":\"df67d6e7152a25c4\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"2f41d65e23f17721\",\"/knowledge-medium/src/vendor/react.js\":\"b52fd0d9b0fce463\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

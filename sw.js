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
		buildId: "32b334165444-57e4e8b9",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"9a736e6a47e2cc2b\",\"/knowledge-medium/index.html\":\"9a736e6a47e2cc2b\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"636abd7c6bcf3d23\",\"/knowledge-medium/assets/FacadeVFS-DLOcWWwL.js\":\"850f219ddf073864\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CCl0iEyf.js\":\"ecd1e7572ee8d153\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-Be4CRYBm.js\":\"a633cf7f9b8d8a9a\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-FAfYH73i.js\":\"324fd1561032e314\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-Cmd4vA7K.js\":\"a1d6e5c5e4d74216\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"91b1de9249bf1ee3\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-yWk54ani.js\":\"9ab0e61c1c5c42e4\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-Con1Z1Ef.js\":\"096bef330ba5142a\",\"/knowledge-medium/assets/MemoryVFS-B3TIXXid.js\":\"074188e1e97c44a2\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-DQX4hagm.js\":\"b633054120003210\",\"/knowledge-medium/chunks/FacadeVFS-BWgrrlnW.js\":\"60681ceb876a2d6d\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-CzcHtPoc.js\":\"28aadae5a74bbe4a\",\"/knowledge-medium/chunks/MemoryVFS-D1dOx1A3.js\":\"da661717d691f662\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-cQervrCA.js\":\"94a49df657c3c8e3\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-i5mjsN4n.js\":\"b86440cc71ee0e70\",\"/knowledge-medium/chunks/Preview-N-HnrmAL.js\":\"b3af31fad1c0115c\",\"/knowledge-medium/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/chunks/card-BhlX4s8C.js\":\"1acb136fef32b99d\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BX99ozMr.js\":\"9099a02c50eb68c6\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/freezeExtensionImports-BCA3zrZY.js\":\"67097a5b8c3534fa\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BUcjfzJ8.js\":\"7ec44c10754bd643\",\"/knowledge-medium/chunks/react-CoEmlM39.js\":\"b0e1e1dc92be310f\",\"/knowledge-medium/chunks/react-D20AGv6C.js\":\"685e5a07edcab114\",\"/knowledge-medium/chunks/react-DI8JTgXT.js\":\"40062ed04be41365\",\"/knowledge-medium/chunks/react-DTUZ_7fm.js\":\"1001cab273128aa2\",\"/knowledge-medium/chunks/react-DWXwL0ii.js\":\"16cda6616d7860f1\",\"/knowledge-medium/chunks/react-DZPbWUJp.js\":\"d0da23a44b90b3fb\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-DNSr3U56.js\":\"5b721cc6e50b00da\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BJG-paco.js\":\"377e78711e93b699\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Q3zIcntx.js\":\"3e600c4e01478a9c\",\"/knowledge-medium/chunks/react-mskSxotV.js\":\"fb643fbb9b117f1f\",\"/knowledge-medium/chunks/server.browser-vBn3urRK.js\":\"8d4800c79ff91fc7\",\"/knowledge-medium/chunks/textarea-DvY0lOFF.js\":\"89c836cb96d81120\",\"/knowledge-medium/chunks/ui-2rzwybQB.js\":\"d3510405307456bd\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"1f419d6fe87d5077\",\"/knowledge-medium/src/appUpdate.js\":\"a8a57501792f2db7\",\"/knowledge-medium/src/appVersion.js\":\"6cc9401242a366ae\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"3a42616391c49fde\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"a621bf72cd5a1535\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"7ece4c657197151b\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"b6dbd46abfff7448\",\"/knowledge-medium/src/components/BlockComponent.js\":\"077abbe7ff787f53\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"0111073d6be75c2d\",\"/knowledge-medium/src/components/BlockEditor.js\":\"431122d6de1940cb\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"acf266184a17c9b0\",\"/knowledge-medium/src/components/BlockProperties.js\":\"f6c11d4ea3c5cb17\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"9795e49844c48bb7\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"363d36980169831e\",\"/knowledge-medium/src/components/DividerHandle.js\":\"516ca24db8f7b886\",\"/knowledge-medium/src/components/DraftEditor.js\":\"4857286cc24ddc2a\",\"/knowledge-medium/src/components/GutterPill.js\":\"641bfabb46aea45d\",\"/knowledge-medium/src/components/Header.js\":\"d30b2cf688f6dde0\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"6e123834f8b75f34\",\"/knowledge-medium/src/components/Login.js\":\"31d5f6269f67bd03\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"7b40889e20f92a12\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"67303007bea894a2\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"be4c8674683189bd\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"9108635b7b8e6d3d\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"cabea463c95f67b9\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"a3a659e562f28381\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"ded39503d439c9fd\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"5bac5714a213f7b7\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"5bc9a4c5d1592599\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"fc8db4150a01e394\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"08d12c7b4648a698\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"7a326a7672aaee1d\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"f55ef59ae65902be\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"2d12855514433b75\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"f9f34472be462d3a\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"947dd832d8642430\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"ad167a37fb15c3f3\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"14d34c265981f1db\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"573eb3e5b111198c\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"c0e266dd83567d90\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"5f4d4ffb8b9dfbd1\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"027a5941f1b2381b\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"34658bd0f15da7ec\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"dde36fcf3e8a1bee\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"a012c04063c1b3a7\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"e39e1c855411eafd\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"2516cf5219d360db\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"c52e4ed7d41243d0\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"7a1a8fb97bb6d11e\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"21c35874af8774d2\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"369839e5886852c8\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"36aaf30167d32d74\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"e63e2875cbbb060a\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"1f2283eafc03e170\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"a0556a7d8ad1f201\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"3403cf06f19a934a\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"4ef7a09fe35ebef8\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"a1e88dc4ff741bf4\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"c6c5e91aae996e36\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"cdde341a9032d31c\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"346cb62af168d77c\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"81081c9d181110b5\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"14ec2de2e7b5c456\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"1e0dc5a1ef08a899\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"a70a2d4a0f99d50d\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"38c05930e3d1dd63\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"fc9cfaa4363e0521\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"abbfd7b600719cf5\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"222ed35aca9be802\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ecb496ecf794bd51\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"41f237d4c601f80e\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"c58a3679caa1c96f\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"7087826b9cebde43\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"62d4dfba93b5851a\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"81b229a71e2b852d\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"0d83ee0d8659f3b9\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"ccd3f502aab50340\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"207709b562f92ad1\",\"/knowledge-medium/src/components/ui/button.js\":\"e518e1dd96372160\",\"/knowledge-medium/src/components/ui/card.js\":\"9a3b85c6a4a81a86\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"6a2f988351eaa0e0\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"21ea09523275bd71\",\"/knowledge-medium/src/components/ui/command.js\":\"044780a66c17de99\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"ba56b77a88b360aa\",\"/knowledge-medium/src/components/ui/dialog.js\":\"a715ea792d783f5a\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"de3f91d7edd5d19c\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"4d102de1f788544d\",\"/knowledge-medium/src/components/ui/index.js\":\"f5938a9a44b5fd20\",\"/knowledge-medium/src/components/ui/input.js\":\"7a09878e510d93b2\",\"/knowledge-medium/src/components/ui/kbd.js\":\"bdf61e55da8745c4\",\"/knowledge-medium/src/components/ui/label.js\":\"2a3a5f28649bc6d1\",\"/knowledge-medium/src/components/ui/textarea.js\":\"d21b0f136c00366c\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"c6d390435a472e15\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"f6bae4957a154b02\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"b9406ad3ab5b3911\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"0041d898db8eb4cc\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"f9ed28b3e1a4c894\",\"/knowledge-medium/src/components/util/error.js\":\"e17ceae1d92e39bd\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"f6c39031fda75d2b\",\"/knowledge-medium/src/components/util/suspense.js\":\"b30a81a102535c3a\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"7ca663a09c4e49ab\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"1b32ba08651f7e1a\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"1adc2df643b91f0c\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"db7312cdd2ec8d2e\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"bb6e3d9b630b4c9b\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"3c8f6745045d3c3d\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"b3aaceb92f7729f2\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"dcb8ed88c5df932d\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"cd51eddca32b89d1\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"36197c7af90fd5f6\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"9b1e3dc5ee530c97\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"cade8fe662950d23\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"88bfe2cc3cd4de81\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"63958467bbf87900\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"a1bc5f419f2758ec\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"244a35b3604cd5f4\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"c706ea62eff9da5c\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"63ba5f962586e54c\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"da77a3601eeca8fa\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"2cf0b825b11844d7\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"ecce673e440d865b\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"80b898a3d4ebc06f\",\"/knowledge-medium/src/context/block.js\":\"1aaf29e3bf14ae6b\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"4836fa5c04da8195\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"77cf1c6d996ce790\",\"/knowledge-medium/src/context/repo.js\":\"3ee67ad4d8539c12\",\"/knowledge-medium/src/data/aliasClaim.js\":\"ffbef78964ebd83b\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"df203d24237c5ab5\",\"/knowledge-medium/src/data/api/blockData.js\":\"970630cb64160e94\",\"/knowledge-medium/src/data/api/blockType.js\":\"44aa3e6970e14074\",\"/knowledge-medium/src/data/api/changeScope.js\":\"438758d215d95930\",\"/knowledge-medium/src/data/api/codecs.js\":\"88db3feca900cc60\",\"/knowledge-medium/src/data/api/derivedData.js\":\"6ae95db296232113\",\"/knowledge-medium/src/data/api/errors.js\":\"5fa3a9922b79611c\",\"/knowledge-medium/src/data/api/events.js\":\"513219280175f92b\",\"/knowledge-medium/src/data/api/handle.js\":\"82f78b5a6e635316\",\"/knowledge-medium/src/data/api/index.js\":\"de45af31d7a50819\",\"/knowledge-medium/src/data/api/mutator.js\":\"642fe004f1846044\",\"/knowledge-medium/src/data/api/processor.js\":\"5fab07ccf84b1c71\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"4355af10437fc64f\",\"/knowledge-medium/src/data/api/query.js\":\"64476e96c3f7f420\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"38b3d6cbaccfbec5\",\"/knowledge-medium/src/data/api/schema.js\":\"82f78b5a6e635316\",\"/knowledge-medium/src/data/api/tx.js\":\"82f78b5a6e635316\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"2a01b97b48460ae0\",\"/knowledge-medium/src/data/api/user.js\":\"65a03fdf0eaf1b1a\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"a8b0a3d199d1b38f\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"19bac13ad27f0849\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"ac93038adc3ab3c9\",\"/knowledge-medium/src/data/block.js\":\"0fe100b9a719c81c\",\"/knowledge-medium/src/data/blockCache.js\":\"5e39006e09d09d18\",\"/knowledge-medium/src/data/blockId.js\":\"528e31f5ff5fde0e\",\"/knowledge-medium/src/data/blockLiveness.js\":\"b2f9e724858048cd\",\"/knowledge-medium/src/data/blockMerge.js\":\"50f982dd55864e33\",\"/knowledge-medium/src/data/blockSchema.js\":\"026ba7eefd6f79c3\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"0a236b448d8c0815\",\"/knowledge-medium/src/data/blockTypes.js\":\"2c187db0070bc58e\",\"/knowledge-medium/src/data/childrenView.js\":\"f89540c0d4779c4e\",\"/knowledge-medium/src/data/clientContext.js\":\"1a4f309e8ff71332\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"3c232ce9d05e78d2\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"82974c3e7ebf0bef\",\"/knowledge-medium/src/data/derivedIds.js\":\"ddca9239d152096c\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"0e15a757bf8cca41\",\"/knowledge-medium/src/data/facetBridge.js\":\"c371c62fd88e0a09\",\"/knowledge-medium/src/data/facets.js\":\"53e50af073de16a4\",\"/knowledge-medium/src/data/globalState.js\":\"001ae38287de6639\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"e40ee87bf269d818\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"ca2c8ce374746716\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"e18dd965e6aeba6c\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"16506e012ce4b542\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"b5d239346db0f4dc\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"cf311af6cf1a6207\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"7bff0fd65948ea3e\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"3f42f47b288af081\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"1b8c131f5f4ec18c\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"0bed07e3f211a420\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"7862c5f760c35de7\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"dea93f4c1514c846\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"94166fc719170283\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"f851a9b8753c4645\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"267e7aa5aba3e493\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"822f59ff9b970053\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"1453535c38e38e60\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"9354a364abbf0d06\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"50ac5cc90cc6fd2a\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"fa9dcd0b5ca493e7\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"245d3a6b1a79dd3f\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"4b823a3a8c509731\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"e42b80f985e9fbef\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"679c168551551467\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"f4d3a7006742c638\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"30bce9eabff730e8\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"a72d9c318aa008d1\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"231899609c5235e1\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"fe2e50138a05daf0\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"32409df1251932ec\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"668b63b961e36178\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"79c08d30091bfe37\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"5eaf93850a66ae6f\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"6b8caf824693b5fc\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"c0b9bd9ab2d3ea5b\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"28afda1442f78d2a\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"ad0c713ac3625778\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"163195833e967e7e\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"18609b945afc3541\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"598ec4235c2d7bb5\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"f18f289be566cd59\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"fe703a5910f823c1\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"c8fbb5412b1a540e\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"4b80caafa580377d\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"898188605c89fd8a\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"1e06f2d9e844bf63\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"88e32de476345331\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"b7d5300f2e9e3e62\",\"/knowledge-medium/src/data/invalidation.js\":\"fbd6113e12e3202b\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"9e676c19925c972c\",\"/knowledge-medium/src/data/kernelPage.js\":\"211220280959ebc0\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"4e7f1d9acec6f710\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"d8de66e79a592205\",\"/knowledge-medium/src/data/localDbStorage.js\":\"c4773c6e2b135018\",\"/knowledge-medium/src/data/localDbVfs.js\":\"ef5f23e26299f112\",\"/knowledge-medium/src/data/localSchema.js\":\"a0646dd29b20a6ee\",\"/knowledge-medium/src/data/maintenance.js\":\"ac85b328a80e8697\",\"/knowledge-medium/src/data/mergeProperties.js\":\"54e220844f4023a2\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"e08f57cfca2e9c4d\",\"/knowledge-medium/src/data/migrationsPage.js\":\"cc3b4e39d58fa666\",\"/knowledge-medium/src/data/mutators.js\":\"ef7a7087695dff42\",\"/knowledge-medium/src/data/orderKey.js\":\"c29069cf1d87ea5d\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"b95da4c58e8b52f0\",\"/knowledge-medium/src/data/outlineSurface.js\":\"14ff0affa01a2271\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"38410ee1276d4cf3\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"7313a759cfea44d6\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"4b4bd82e7ba10fb8\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"45c70c2e429b582a\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"affe84a29cefdd80\",\"/knowledge-medium/src/data/properties.js\":\"b14d6165bde77632\",\"/knowledge-medium/src/data/propertiesPage.js\":\"bcd83b19a0dbee1a\",\"/knowledge-medium/src/data/propertyChildren.js\":\"ac87821221651e78\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"05a161af9a3c880b\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"6b149f05bcf54181\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"01f1e805c8fd279e\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"0d7ddf764027fee7\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"8265772d890a56a3\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"0bb57034b751e202\",\"/knowledge-medium/src/data/propertySeeds.js\":\"aaf50d3012fafbb8\",\"/knowledge-medium/src/data/recentsPage.js\":\"edd7bf6297b2ef60\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"74d724520bf060a0\",\"/knowledge-medium/src/data/referenceBlock.js\":\"fd66b75151af7325\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"046116c56144db3d\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"437eeac9eb8bbcfc\",\"/knowledge-medium/src/data/repo.js\":\"2ca8db69f514bd52\",\"/knowledge-medium/src/data/repoProvider.js\":\"f238d26f64ce2625\",\"/knowledge-medium/src/data/rowProperty.js\":\"e8140ab72176d7b1\",\"/knowledge-medium/src/data/searchFilter.js\":\"363fc88381c2c8e6\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"c3b956adededba30\",\"/knowledge-medium/src/data/stateBlocks.js\":\"28953829d42757a7\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"57e6836be0eac68e\",\"/knowledge-medium/src/data/structuralInsert.js\":\"969b19eb7c472822\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"95bc6a51a28ab10c\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"91f4faadb4759795\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"c3271de1d36867d5\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"4fa7af0dbdae33b4\",\"/knowledge-medium/src/data/targets.js\":\"1b93dd8ccece8d1d\",\"/knowledge-medium/src/data/typeColors.js\":\"5e93187481ea0a0d\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"426cf3b2da90c76e\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"7f044d90487fdf03\",\"/knowledge-medium/src/data/typeExtraction.js\":\"d03ac5d208c41fcb\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"863834e978fef22b\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"a4c025b5a4991df3\",\"/knowledge-medium/src/data/typeSeeds.js\":\"358f9c0ee2fdfd34\",\"/knowledge-medium/src/data/typeTagger.js\":\"f51bfd5e0241bdc6\",\"/knowledge-medium/src/data/typedRecords.js\":\"ff7d71cfad6cf87b\",\"/knowledge-medium/src/data/typesPage.js\":\"7ea0c63178f6abb5\",\"/knowledge-medium/src/data/userPrefs.js\":\"c752570740e10af6\",\"/knowledge-medium/src/data/userSchemasService.js\":\"34660563563c1733\",\"/knowledge-medium/src/data/userTypesService.js\":\"20f2e59ff4c8aab8\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"a4856709d7cd38c9\",\"/knowledge-medium/src/data/visibleChildren.js\":\"663e4b4aedf6f0a2\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"4f1ca634c5d6eea6\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"5a3a7d301c95c36d\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"046ac195361d3612\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"96d3c854d28012de\",\"/knowledge-medium/src/data/workspaces.js\":\"80f42e2d9927e8ac\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"e15147d56b9ca9bc\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"8616715d023c607d\",\"/knowledge-medium/src/editor/atTrigger.js\":\"c38c9b69a14450dc\",\"/knowledge-medium/src/editor/autocomplete.js\":\"615548a4d6641010\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"eee7015c29780b81\",\"/knowledge-medium/src/editor/contentFlush.js\":\"dfbead2510a88780\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"d0ddb4b8674d356b\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"5a78806f4a28b9fc\",\"/knowledge-medium/src/editor/insertImage.js\":\"0029218451ddf8c9\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"473e541371d01b5a\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"c4b476874dde2faa\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"1adc6d0a99dace77\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"ab1cdc8bf91d3a9c\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"b02804e67ccf41be\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"73c0f849a7c13ad6\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"6110f8a327556f1e\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"d5afc2a38f6e6fcd\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"351df0bdf6cf3875\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"f32426502ec0b20b\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"17adc711f8ee0ccd\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"e3c589ab5eb623b8\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"3d5af83a76b9b1f9\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"dcc4ecce35784505\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"1017770e107cbb4e\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"0a4f8ffe310eda30\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"c9af677f75757ac8\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"600379d0e87959b2\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"0c3ed9432144de70\",\"/knowledge-medium/src/extensions/core.js\":\"f995bf58294ccb42\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"7455bc83679aaa86\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"eb9cb0e91f31ae65\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"2b18e984d9ded2bb\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"9642be7b44c66a11\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"6f3c472085982db1\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"701fd2e703c02a35\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"6d1f74c168f1f327\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"7045cd37860693cb\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"6ff5d22d1ad5cd61\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"61a1f7fa5d2ed93b\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"750777574e22d382\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"be856fb1688a47eb\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"4b2415c654f521c7\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"fd4fc20221982ae1\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"df9331fa6eb55f12\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"b06168e076facc63\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"de890c1943070018\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"67a9e5f0047f7964\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"d10926ff15710c75\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"9a08ec2c25674ab9\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"cdddfdfdfdf5b24d\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"a5eda0b592c43d5c\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"4321d30f2e7fc465\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"2e91ac97e1973219\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"348c0c3248df0bfb\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"246f10a2218874f4\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"a50e74389c1ce9c6\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"ab341e65e0d9dcec\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"4981f6bd96b8139f\",\"/knowledge-medium/src/facets/facet.js\":\"fef6e8ee0f87c105\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"1cb024b255a4d622\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"cb12d8b0d2196cf3\",\"/knowledge-medium/src/facets/togglable.js\":\"b8b946e2f6879d3b\",\"/knowledge-medium/src/facets/variantFacet.js\":\"f34146bc98cd9aae\",\"/knowledge-medium/src/facets/verbFacet.js\":\"ecfd91f4fc269a95\",\"/knowledge-medium/src/hooks/block.js\":\"52f54ffaaad8c308\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"434095e93fcf5417\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"4782feb70a4bbf64\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"9984d2645ee792ae\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"ff0dd282ba7eef80\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"996468b03fb1a747\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"f018c763a27af36b\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"291357304edbbde3\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"ced9cca0ddc743a9\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"43631a3c76bff95a\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"b834b330ebb3a219\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"53fa4ee4db154137\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"01fb6600adf0373d\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"47d33d3ff51803e1\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"05e633343675b10c\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"68f2d8af3b5f23a2\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"4e9e6805680842c6\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"57639f8e152249b3\",\"/knowledge-medium/src/lib/utils.js\":\"c8618ab851ce0b84\",\"/knowledge-medium/src/main.js\":\"b7d1448ccf277fe9\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"7d16f1d481828c7e\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"bca336b562bc4896\",\"/knowledge-medium/src/markdown/context.js\":\"827d4e0dcecc80ec\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"6805e35576954512\",\"/knowledge-medium/src/markdown/extensions.js\":\"9d1dd0242bfd6d37\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"5a9baf8165357d8a\",\"/knowledge-medium/src/minimal-editor.js\":\"51fe61337f95aa93\",\"/knowledge-medium/src/paste/armedCut.js\":\"2198a42e6a4aa9fa\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"d31df6132568ebc4\",\"/knowledge-medium/src/paste/clipboard.js\":\"707caf51cbce13ee\",\"/knowledge-medium/src/paste/decision.js\":\"e936d60760bd1492\",\"/knowledge-medium/src/paste/operations.js\":\"9d7b22835efd7769\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"ff3bf5047a1f5018\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"2121775df687b2ca\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"7d1a6664d44674c0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"ded3eddf26890075\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"fb1132e09c3a40aa\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"625176eb5aae6ef0\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"4f3d231746473ce8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"1128c92d3a1093fe\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"580158d4dde6ed6a\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"a1d9bb6437dd3866\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"e1071009f4b3913c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"3356dd5d0add263f\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8f1774b26965d756\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"08909dcdd5b71665\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"fea8c83f55746fbc\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"de4393f2b511698e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"171362b7d8a0b19a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"baa6de002cd68056\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"8dcc771631a0d1ea\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"c4e98b4dbfcf1ce4\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"f0f15ce77c22e5e2\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"c38cec2884584b6f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"6bcc575e5a5bb142\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"be8edbfc9f36dafb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"101da064d1b04a7f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"482e6a67339f1f3b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"a5b328490f2eb8ce\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"2cf2a839c71d0701\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"0cce26ceef6cdc34\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"031ea8a29d28b128\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"27d306d0810a7cba\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"e2ecee77528b4fe4\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"6ea0838f416a85f3\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"f8dd76e18eed7cbf\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"1746af24467760cb\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"785d7cee1f0d5924\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"6d210856552c8bd6\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"fc4bcded07da8f6f\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"a9d0387c8dff37eb\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"31d6e4402dd4c558\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"7f6ed1a447736a8b\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"e3588da7d41f2544\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"abc41826f299feca\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"951f42f197bdf13e\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"23b0bd1968483297\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"c4f57e81323438f3\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"452eeceb8f740cbf\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"0c4a6d193a9b1253\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"6711034dd9dce652\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"9289837b97e34af0\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"7bd1afead3739425\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"faad31641934509d\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"7feeb8772dcdcd0e\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"b30fde0cc40f3d8b\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"0caea6122852f3ee\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"b4c468810659aada\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"3403a47da96e9131\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"0a2fdd7b822ed35e\",\"/knowledge-medium/src/plugins/alias/index.js\":\"11bcef62bdfc80a0\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"6be4cffe82b2f8b6\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"2a0f47b9615aa960\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"b9af136bf88d3113\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"bb61d8d1df33a1cd\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"f42c0e39b3745944\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"30ba186bd08c77e4\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"34fd5ac008ede8fc\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"b607ee044814ba7a\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"338c5366ffa41d31\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"15f18d9b33fae90d\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"33101a278939742c\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"8e37154321172423\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"d0fa870c075cf685\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"3965d07a74ac0fcf\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"f7292ecb427eb95e\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"c2bab0b387e11609\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"978afd31cf12d2de\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"b3e9bc33dcb0e597\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"5f0a892adde559e1\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"5cb6ba4ed5d4d55d\",\"/knowledge-medium/src/plugins/annotations/ownThreadPicker.js\":\"c4a4aa7ea5c6074e\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"a2a00a04e12f4fe7\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"9306988ce4e26de2\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"22e5ba8a0ec93b35\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"9bd377a8ce0da40c\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"b492069ce1753909\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"acb874ccc90f2295\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"3f4687fdacc0bb0d\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"0517be32b7debaf4\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"c8f6fb9a89fba0f8\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"bfdc3a0e2953b896\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"86dce80230ae8d73\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"edc07fa1e266ec6a\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"c5608dbcf38237dc\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"a47297676cb1438a\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"11f6ba9712fef510\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"ff3c6da6a21bd7fa\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"d7d8e2e7ca32ab7b\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"4c5194cf08e1065c\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"f7dd34c38013e30d\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"01314978653614f1\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"c1405528ee5b18ef\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"a3e0840be39d8cdc\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"ec041e601c4390e6\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"97c45521f8c34e54\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"a8b31bbce7615004\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"619fe19b885bc2e0\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"73d8c389f484d52a\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"230cdcf730cc6341\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"cc6c645a154ba4d7\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"f6f6ed7e6be16f8a\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"aa7a8fa4b6f68f0b\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"368964fd939d301f\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"104ac1d896947042\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"71bb97144f7a0e98\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"ebfdaf8ba99c3d89\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"6d0c232a53a8a1cd\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"66162f3acce1b722\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"0d832509c2ccd878\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"024bf0070073d960\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"c44e84cab46753ed\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"1506c7e88af87c01\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"32ffcd88500d1eaa\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"14d3e46e2917feb3\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"52f3d5e08e269dc2\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"72b20088b97c25d1\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"e25b0e256162b1c1\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"ca8806427f4f62a7\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"dd92a4da535f312c\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"b2a908c116dd31a9\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"67f69fc5e537ae71\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"38a7e70ddbfab958\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"940a26c5be6e9629\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"054a8cc8e425faf5\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"dd3f4a9ef2f03390\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"714a6afef4b1c883\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"253ff355e2a00138\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"9a65800628b4c090\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"8172350ae785f0fe\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"665b04ed84145ac9\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"5ca86ad0597fa233\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"96633016b86d87b9\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"8bf68f22abad5fe7\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"c472f8975b040cd5\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0f52acacd4954d5b\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"89e42e14f8c9a160\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"a648de33c70da860\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"56568612bf803b2e\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"9ec990ab88482342\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"6bcc58f8257bb94e\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"6325b6da0eca5210\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"3cfbcdea1ff31fe9\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"d2329758756791ca\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"3902e7ede5122c70\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"d007b51c0b1aef9e\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"018d25127d7530f4\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"84ccd6d8c6b6831b\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"164cf8c36a82ccba\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"48c90b2c6107befb\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"639b1b772f06606a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"d43019dad1dadaae\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"69a4fe7d39e919a7\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"2c346cca13d848f4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"adc87f341f2d60f8\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"41133bb6f9532ec8\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"9ae37a6a21c94386\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"5257eeb583e84af4\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"3dd22381b5fff397\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"8cf16831cdfa6200\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"4927fe4ae4d5ee3c\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"13b1aa0a9703e2e0\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"737b663356cacc23\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"b6127bf1f3662cb4\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"7454731ddc3b74df\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"1587965974521c18\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"79cee883b5f7413d\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"4b593b701429fd4c\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"118f4b3e008bb1eb\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"8d4ce3dba16271a6\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"b7a16fe88e45d105\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"45a48fb8a2603b4b\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"0d7411d8bfc0189f\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"1698317f4747444b\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"248426c558e1bc11\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"d9185886ae7a31d6\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"8af8aaf4fd40aacd\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"3a67c2effe791148\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"c3869e7844e11587\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"5b6da6e712f55c89\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"34a91cdd0e1d6da7\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"b1027dbcec677791\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"0aeccd79fd960d42\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"84ab0cbfe28ac374\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"871cb65ecdd344e3\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"7161803003995865\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"5418726f341e5fbb\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"1346bf30d5156372\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"efeea32e864301c9\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"651649368639940b\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"f6ee03a3624c0e1c\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"f62ce386afaf100f\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"70593dc80d9d4030\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"6a2e8ee5d590fe2e\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"8808926fe8e78585\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"bece44d27e006743\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"cb599dc6ac566259\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"02a18386d6c762b7\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"2c73011d1b0b016c\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"622460f6c0cc8170\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"f2f58a3e9c974a01\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"53a902a402be1a5f\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"26501f3c7450aa0c\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"2aef1c13fc7d0930\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"c10e3a9889e5ec1b\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"e7c262587bfaf54a\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"d61c5f535268e80e\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"c84258c656ef9300\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"3f85c2d83a9cfaf9\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"33142bb2faefc325\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"c635bd11b9d681e6\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"ac9ebdd2ae97b050\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"3cbc4a574728e9ab\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"8e66bdc1bf3eabff\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"339b04754a78615f\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"9a2a0b8a861b61f8\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"23e16c260c785690\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"96ef351f33e680f2\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"067e2ad6051f6454\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"45a0d2fc74a7cf60\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"f8595942c429a4b6\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"03cfe11f01e73c23\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"72028042da636d96\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"daded64cb6ffc52b\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"fd1466a00aebc1dd\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"78b93166b8043010\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"5974faea581a518d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"721b7a9e36307cba\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"b343edcadb3608fd\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"e32928c02f40c46c\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"61ba3f5a3e6c0d6d\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"4c2111b9112ce858\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"ec2f8e3c93f83a8f\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"fa6df062f938a0ba\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"990712218176fb8a\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"099df33f5142b1ba\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"cc4b46affdd8bc3f\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"f3a259c54a0d774a\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"af7ade746a59c07f\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"7365a116ea428743\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"4c382baf170107f7\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"6d451eb4355ef358\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"f5f1cf056913a980\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"60a0c98e52aae21e\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"bfc3b3712bffcf97\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"64f2bd45e68c09fd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"08336dda206bd79e\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"30b5c1787dd0f03b\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"a8680dc11ac20a74\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"11d71f08be3dfe31\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"fd4202edf599438f\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"e9c1f8e6311faab3\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"b4cd5676933840fd\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"4c5bd1c2aeab30f1\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"3172128f4c6c14be\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"8ac47170e70c5661\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"f06b2970f9a476e7\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"bf55613556e38fd3\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"e36514679ac94fa0\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"c7d85c066aa8b0d3\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"39a4fb271e50152c\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"2589d6f883597d0c\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"373e2b590a4f7bc9\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"25a79ea0537c7970\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"c153afe21e216811\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"afb597c452ed025b\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"c5a68246475d9bf9\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"afbeb967e6021211\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"a603927e2251e92c\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"5a5102edd135b3cf\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"ec242b2f7f9bfaed\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"6893757aac90fee4\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"b59466d18fc5ff5e\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"136cc74b0f9131e6\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"6a54f9398fec6919\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"725bf1fe9b6a9df7\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"94baa0844eb703af\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"9fb33e8f11f11465\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"6568143537d6dfb9\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"b797cdb9f555ac41\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"5918365b08b2fb56\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"afa3cb4bf8cf7fd2\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"9620af1fc7116c64\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"14fabc23c5970cfd\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"beaf9a5137a558e4\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"9623daa905c11742\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"439829510366a733\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"7cec65c68bb3c966\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"ef151c9507ac359e\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"d4daa6d8fefbbea4\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"cf840af1d9bdffec\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"b6a07a51886f3dc2\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"87a322bc9bec394e\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"6d2cba9ecbccc50a\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"e8f41425ad572be3\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"29c562354114c7e9\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"e5ca7e22773afc41\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"25bdd1dcc7a289fa\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"45b29ea23acd07b4\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"c3351cf622c36173\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"9051a606f132e07b\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"f8de4f6ed0e62174\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"094aba3c6a509f0b\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"9822962035774f30\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"b8be8508c6a906a3\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"59c324cd82d7906d\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"9d28d5ca0b9b57fd\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"860f97ab6739fef3\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"a9cff78963a11092\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"c55c30fcc59dc803\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"f00b8c269221b2d8\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"c0cf1c48cc8823a5\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"9686a01fccfd511a\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"73319808c11b8a48\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"f63c0acfd29fe282\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"4b10085aaba519eb\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"810cdd10afb7735f\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"f0043d8442ac187d\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"81de82953c46b4da\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"b035158561925856\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"3fbeace08f6117c2\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"607764c677fbc904\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"8b4d68b359568c92\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"e864ef6d4bf64c62\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"0fb4e42140e7c2dc\",\"/knowledge-medium/src/plugins/geo/index.js\":\"22d4e5799d782105\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"4766a050b6db88cb\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"14ec3090f032ad06\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"bdb416eebd4a8b28\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"15be43310cc9828f\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"5b4e6b66ed295234\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"8a6aa43c51718748\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"9d832f22c165b9d8\",\"/knowledge-medium/src/plugins/geo/query.js\":\"5a7c8d71bc529571\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"263e311028efcb72\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"1aa7f2b9ab22189a\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"256fd54cd042f37f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"ffaceb25a1a0aabd\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"51020f6d7bfd7a78\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"277d2bbcf27319dd\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"f39e0e7502d2f90b\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"bf9e2b8fda89074a\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"6acbf79818be1440\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"9ca74737491b7d79\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"d8ba22d85273245d\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"d9377a689db42654\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"c328a20a2169eac4\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"b55900cde3c0ed09\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"3f4f637bf784de56\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"b91c15361b8dc9dd\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"1366ac870cbd5a64\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"8599d869f3826571\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"1b052c6135984e07\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"e66c026183190d8b\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"72ab5485ff59b97a\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"24c70b69def512c1\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"2c6dc54d49bec86d\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"466c931eb0c7814b\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"a084413e2d4acf18\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"69356be23a405c39\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"f55a7fb5234e367f\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"805d48ba97145f98\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"e12461a377b12167\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"9f047db3a0c79746\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"0fd0be3b1d941221\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"642245d7eae00c6d\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"9826318a374640ed\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"9d94c4dd4ae1cd44\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"76e0bb8f0cbb60ad\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"1355a0641a3b7ca7\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"ca7b00a6e2a82cd0\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"a50e4987227ff326\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"fdcd5e2b0906a07d\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"4433aa6697563d19\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"4795b6c80224e358\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"aaa7f7d904ab3516\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"57b0f2ec684d4f3d\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"10a3c437ca3183a5\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"3ff73a847f5f65a7\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"6d47c0ae742cb3b8\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"39a4a10abe4d8327\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"669223bf447928e6\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"161c20126a11e4ad\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"0f7558af543bfee2\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"ffdb31ce9a45dda6\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"c872129284e06c66\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"9bb5e9f81c96f6d4\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"3e63ac3dcb58c7e5\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"0aa0a1bce77152f7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"3c79a717fe02ea1f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"645a3fc62eb56406\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"9ce37c73b4e86d04\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"e3b3e07f911c9698\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"69677772a7bb95da\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"59daa094ec2bd140\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"c00a0a08097ce6e3\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"9b881d863a74e1e7\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"9e47ccb596e2ca87\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"7ca92d2fdc179225\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"0ecb6b8b25b11540\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"2ca443c5be230faf\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"6bcb8a1f0e532d87\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"30e6cb61b2c36f5a\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"44307baaf43a8dd4\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"a933ce46e79736c3\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"3c56bb1c230950f2\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"504f98bc9c640234\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"fb4d0b18c76b912f\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"1cc700e1cf31ab40\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"6ccc36a1c58079ea\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"8695b4bf8e313d51\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"d24ad456973c28c6\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"1b2cfa29071c1259\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"180909d444a3752c\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"dc651cf891a07569\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"b36de2a40cf7e7ea\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"3f7394c8ab9d64aa\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"ca2bd33f5241a65b\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"ed3940b780546825\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"bb9be32f5c5898a7\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"76b91d9db198c718\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"1bd57a06db915c01\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"f7e6d52ba20e9415\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"eda172b960f3e410\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"ec0cc4ccf5be2079\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"f192255018474d06\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"6e3295cbe585e13f\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"a1ac47437b8730ed\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"1a8d70bea42df40b\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"7aa885db81d05826\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"600443495fa2352a\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"8e0d6fddd2484a34\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"030f7e8ef18c91c2\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"a0b1aa9f5b85fcb8\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"cf1d76c2eec94a1a\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"f8e7a88a102925f5\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"225215c53ff1bb4d\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"bc5121d9f73a6836\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"88cf9ca1675b0322\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"9a9445f9b7404c16\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"5eac63ed7a8b419b\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"40f0dc600ceaa59e\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"97ad9dafaae782ca\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"e3ff0ce7068c3328\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"2fa8f3d1f48fb0c7\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"c5459a37c5cf609e\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"ce4354561eb0d611\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"9596e0b06d2654a2\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"3a20f94fc7576b69\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"4de9fffefd2330ae\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"d02b047ef1a9f474\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"92cdfe566bb3d19f\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"a0de9d26a9ca35c7\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"ab15c3da01899bbe\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"45a52caed395f849\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"0db25b457c565817\",\"/knowledge-medium/src/plugins/recents/index.js\":\"4d95ce09f094f364\",\"/knowledge-medium/src/plugins/recents/target.js\":\"1db51545f5edd085\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"32a079bcdd7c6753\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"ea146722e0a5e095\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"7819c34f107e7758\",\"/knowledge-medium/src/plugins/references/index.js\":\"2dd6839ab9f218d0\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"483d7d28fe5403db\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"a06a5fcd9959802f\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"5fa64df5dbdb09e2\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"4dea4ea0d5bd7a89\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"00660f423f29cc04\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"979eeaa33f413057\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"3f82710bd10fdc89\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"7581bfce8c061491\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"74d8c433093a1ef2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"3f719c9d0c925c9e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"6433c35334d5e079\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"ddf896bbdb53ee8a\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"20f803b04709a9b9\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"9fd7244aacba4333\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"4f96694faec27b0a\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"b45bcb91e2ada757\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"d2e553e6bab3ccda\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"f1def2d2cf30dc2b\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"9418b83a8466b565\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"46f02a85c1c03fc3\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"1fcace2ffdc2a26e\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3fa7fd830c54cc86\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"084729ca2c0676b6\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"6e1d9c5a61ab5fcb\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"fb61c974f141c4f8\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"936448c52f634bcd\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"8088b35c261f5a0f\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"1bbf5fb2a599e0c2\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"350558370fede9a7\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"b1a3642a60aec1e9\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"c43603edc5d2850b\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"85544a60d4ad9e19\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"ba061ab422009955\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"5a5dff72815992e9\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"2bed9af97db0606e\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"fab45df9b714ce02\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"d3e230001f7c3cba\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"40f3df9a0f0b7460\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"c5339439fae224b5\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ea718997b9dda969\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"235562c9b6953417\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"07f8eb32da00fb93\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"c076f6d121a42c0e\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"dc95e2ec1564f04c\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"35524f7b66969b8f\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"13cad4286b3eafbe\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"56f71a65f4fe44e3\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"a4117de83d89bf87\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"519b81d2c185892c\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"8048ca00c8983fe4\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"cb33c1408d4854a3\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"a8299638b731f244\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"da239c3cf6ba0c52\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"31f5944d0b7b7937\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"c7bb3e0e9f4a7140\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"c63ecdbf4974012e\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"152f9fc70ae2c2d7\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"4cd6c44e28143bbb\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"40d0dbfcc640c67d\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4e15923ea03ec0e6\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"1f25c293b8295023\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"1bd6816d9f039227\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"3628e20c6963c94b\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"27b6a13c0ec89c34\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"5a1364ce2da25a88\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"d366ea13a7f0af7c\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"e740218c87c0855e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"47934202c36cf9a3\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"1cfedec59149db75\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"fd18e9799b1eb822\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"a3ebf54a19aa9f77\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"4a3b1e7032673bec\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"fc6fc5cbd9326d37\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"6ddd14abacc34f49\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"0949d4724cb99bda\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"0b6e795d565384ae\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"7128723f1cb798ba\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"ae7f1cf7d4d73f70\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"03fb78b860570e2b\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"3e9ec2d76964743e\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"647028e17ca15028\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"9871504051991805\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"82e17e7dc7a1fcec\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"5076e00e250457a2\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"e3effb77a917a2ad\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"9bd1c50ca7a3306c\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"86659932b6677ecd\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"d652126c46940fd0\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"17f0646f1a6a5957\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"bbc087ef17f425e5\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"a3df039b869eeba3\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"fd578b796e73881f\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"62376a9a059c78ad\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"a0b4e33b8d08a152\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"48dd6c18a374231a\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"2337928fad5aad53\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"cc24475fcf3a913e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"ed211d1af83a5d28\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"19d1096cf87595c7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"7bcccc5884990a92\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"1ba7d80081daf7a8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"d7d1c048a6851cd9\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"16edc3029412537b\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"eba0165213c56f14\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"4dbadb6adccdfc21\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"d91511ee15cbb59b\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"dd3e57b8d693cea2\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"440c8c4841a78c4b\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"37a03eb82529a538\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"7f1fefe4be98a680\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"120ecce3988c014b\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"eeeee35175682cb3\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"b2ff2865ac7b1483\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"fa300f905fd692a4\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"09ba3379576e029a\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"d9ca7221a7267c33\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"b3c6792996ab4775\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"6f935056970503fc\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"db0269baba5473d3\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"fc10ed3e6cd0ecad\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"283c99c364d75ac3\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"243bddc5636d77df\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"a14f4df11fb46f0e\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"73688cb3f623073e\",\"/knowledge-medium/src/plugins/tables/index.js\":\"5e08425927509d80\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"394c303aa250307b\",\"/knowledge-medium/src/plugins/tables/model.js\":\"fcd5ffbea6751597\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"1a683e4b24853ca2\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"e62c3c24d721a3ed\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"775b94abde1007dc\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"cf3a81eddddb35e1\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"7e6ce250d2b89758\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"ed8178042d5d0364\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"5bbe2e479fd4a58e\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"68ffffd837ba1a12\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"40e516bff45c6fae\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"4aae82d236560afb\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"da1b0a092410b167\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"35571c30568913a7\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"56d2f3010904b9c7\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"cd11d4add55a52cf\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"f4e84b65eabb15fd\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"36f296bc2b2de37b\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"51644da9545afab3\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"605a5471ea1be72b\",\"/knowledge-medium/src/plugins/todo/index.js\":\"0420652b28da5078\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"f9f293370d8deaf8\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"d127eddf06d81ecb\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"4b659f9e49516b5c\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"7e4298e55458d4ea\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"44a1c354dce145b8\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"ea9e7153a0a23ee4\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"87323003a735affe\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"7b22527e5e97f052\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"ff1e703e0e76d8fb\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"5db75eaafd44191f\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"cca5e95189241be9\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"a97b64112cefad73\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"70bbce40bdc7c668\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"5e8404cc02cc0393\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"c057a91784135b32\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"f1e60f3b05aecd2b\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"f1b4bca56ebf5ade\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"4258c5b8947c45e1\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"f37a643bc003e46e\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"197df4f812e0150f\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"7894c8815a3ba730\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"eb59747038c3b3c1\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"a5a5fe8d94b388ca\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"8a3bc0db6636e778\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"0eb414be80adca1b\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"6878541408a2418f\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"b72f2b34621d2a3d\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"b2008e59215ac31e\",\"/knowledge-medium/src/registerServiceWorker.js\":\"c91fd6b1a01a7a3d\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"1fb679445d5319e2\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"6bce15bb86023f7b\",\"/knowledge-medium/src/services/authStorage.js\":\"86339e8c0ce8d469\",\"/knowledge-medium/src/services/powersync.js\":\"34ec6e6b15637bdc\",\"/knowledge-medium/src/services/supabase.js\":\"4991364478eb2382\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"e645d6d1c9276fbe\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"22de364a1a32cc2f\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"e89ae11360983d99\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"d0455aa063419609\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"2d80e842dd6aae98\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"3551cd2de7927ecf\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"297b021cbf0f7ca6\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"3b5f0a3b2e8a29f3\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"9a111c06c5ac1bfc\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"6fd82e0440c5d3f3\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"ea3691343ec545ee\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"b8664d8e256ea4f3\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"49d8220b58662dca\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"9cb5b2a84102acb8\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"4e6bb1c80c5bd244\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"2d950c0b4c9f15c2\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"892d93e5c40fe456\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"004e475666396dc0\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"727219c22f1d64d0\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"634a82ff760a8726\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"26cb3a9484deea93\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"128f2e25b7fa8ec3\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"21128f9af4340323\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"6039617f2cfc37da\",\"/knowledge-medium/src/shortcuts/types.js\":\"5428e7e137198248\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"4800d245b651642f\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"0d7f742ee30e98fa\",\"/knowledge-medium/src/shortcuts/utils.js\":\"e61278a32e4731b9\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"42bd55ca0a67be73\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"c09e621f08894d86\",\"/knowledge-medium/src/sync/byteTransform.js\":\"768d16cceaf28673\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"4c0e8a78baca04bb\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"2a7442b29d2795e8\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"31cb53d1e2384e00\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"b761e17533469108\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"7fd08d9fbcea4a22\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"02cfda8166519502\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"24b0124d03306a54\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"3a9c1b5c933cd0e7\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"a883a3d799259379\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"3f1511d2dec88c4e\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"c05474cf292fd437\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"c731be64d063c46a\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"be8a11bd8b773331\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"8f99cbdf5836cc26\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"44351d12c4f70f5a\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"45cf24ec02506411\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"323ff1e14b3c74dd\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"27f28065637bb7a8\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"78bbdfb5d76e14d5\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"61bfad85acc543de\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"9f247fb4ffdd3c07\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"46c57b02dc05235c\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"e82349c448410b6c\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"4921bc10f0815982\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"92289b241b6e921b\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"f0a038d84f166a2e\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"c5cb9361a0981c5d\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"4e70559020b89935\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"5da757db88fce910\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"eaa8862f9e6af404\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"54946179c4ffa5a5\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"354c8ca3100ed341\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"344c90a3aaf5a1a6\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"fcbbdde804eef74a\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"3f04f1321427f8e4\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"b61b136f63fe7db6\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"9bde1c7a30694834\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"cee2126f503d6c46\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"125f208c4ac918e8\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"eb0f8bfd12166094\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"d30c34a71e440db2\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"263916668aeefaea\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"880420bdd2088b53\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"04c0e1cfd735b5fe\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"d419ed73d102010d\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"724896505d1732b5\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"8cf5de7a5a03b7cb\",\"/knowledge-medium/src/sync/transform.js\":\"07adc892921e1d9b\",\"/knowledge-medium/src/themeBootDefaults.js\":\"72312afa2c90d294\",\"/knowledge-medium/src/types.js\":\"f21be482f5f4d96e\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"f1ba232f8dbcd61f\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"a9159969121bb12a\",\"/knowledge-medium/src/utils/array.js\":\"8d899b86814ffaeb\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"10993f6e04b2bc8d\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"ac35f52953b646b4\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"48aae7c7f49526ab\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"bfcefff4ce2ea5f9\",\"/knowledge-medium/src/utils/callbackSet.js\":\"03db63e6f47ddb4d\",\"/knowledge-medium/src/utils/clientId.js\":\"db43a4c367b5adf7\",\"/knowledge-medium/src/utils/codemirror.js\":\"44de3a7f745b730e\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e2d30280d31dc119\",\"/knowledge-medium/src/utils/copy.js\":\"0cba032c01b3575e\",\"/knowledge-medium/src/utils/dailyPage.js\":\"95278a57e10f7d86\",\"/knowledge-medium/src/utils/dbForensics.js\":\"fb4f428c7a27ab30\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"41d87a5edad11ae1\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"bee1c50e7adcca1a\",\"/knowledge-medium/src/utils/dialogs.js\":\"14316238e7436e83\",\"/knowledge-medium/src/utils/dom.js\":\"80e200d0917f406f\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"a6b68cfe75f36033\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"51019845c43f5448\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"3b384eba76228a10\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"e1bf8359fae9cb64\",\"/knowledge-medium/src/utils/flipSlide.js\":\"1da01bbcbdc3651f\",\"/knowledge-medium/src/utils/fnv1a.js\":\"7e4f8ac8e4e7e320\",\"/knowledge-medium/src/utils/formatBytes.js\":\"6cfa6a20e7b1ce8f\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"1fb9d589bc0a41f0\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"09bced13cd078767\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"cf97bffaaa8d0c49\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"b5fd3f4e0c2b7151\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"71f2db97e6cfd4f8\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"fba592552e386760\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"d2d47a1f970ba831\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"90b55ef329fdad4a\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"439baba820a399b5\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"92f049b013aa24dd\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"93bd85f4d9d9a0a5\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"7a4d9859c81cfa34\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"3a5252056c7c72b3\",\"/knowledge-medium/src/utils/markdownParser.js\":\"933fbb34e8aab119\",\"/knowledge-medium/src/utils/memoize.js\":\"69879b7ded00488a\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"179e9aa7e95e18f4\",\"/knowledge-medium/src/utils/nameList.js\":\"c6899dc8efd8b037\",\"/knowledge-medium/src/utils/navigation.js\":\"71a3e7099db3037e\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"fbe505dae251bbb5\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"51c979009855540d\",\"/knowledge-medium/src/utils/panelClearance.js\":\"10803c58ddbd86ef\",\"/knowledge-medium/src/utils/panelHistory.js\":\"de10b3aec0b6655b\",\"/knowledge-medium/src/utils/panelLanes.js\":\"4b268deb8e4b5f97\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"b7440618dd1c142d\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"dedfb6d86fa58a15\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"bc0735371f8924ef\",\"/knowledge-medium/src/utils/platform.js\":\"74cf149dee604813\",\"/knowledge-medium/src/utils/pluralize.js\":\"ea0c472f62ef418f\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"6c1c2c3983411630\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"6b5dbc11fce33e5e\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"535d81e87712cef8\",\"/knowledge-medium/src/utils/react.js\":\"001944fdc82476eb\",\"/knowledge-medium/src/utils/relativeDate.js\":\"b53202ee1b1e7fa3\",\"/knowledge-medium/src/utils/relativeTime.js\":\"e125f1d875e34c2e\",\"/knowledge-medium/src/utils/renderScope.js\":\"855fc4b18d2219db\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"6b3e48834ee579ff\",\"/knowledge-medium/src/utils/routing.js\":\"765b24e486774227\",\"/knowledge-medium/src/utils/safeMode.js\":\"7618e8d355f7114b\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"80905734300f4e0d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"dcd12faaddb4140e\",\"/knowledge-medium/src/utils/selection.js\":\"82898484d43f05f4\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"9ca8ba91c5051275\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"62ecba8a6b2f99e5\",\"/knowledge-medium/src/utils/state.js\":\"1699da975bed743e\",\"/knowledge-medium/src/utils/string.js\":\"0703f8a8204bf8a4\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"20eec064130e65f6\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"33ef6b567edc7957\",\"/knowledge-medium/src/utils/toast.js\":\"0a4619719a919332\",\"/knowledge-medium/src/utils/toggleStore.js\":\"3965979305b66012\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"05cbb7c8c7d1609b\",\"/knowledge-medium/src/utils/userActivity.js\":\"87138000578ab3a6\",\"/knowledge-medium/src/utils/viewTransition.js\":\"db3fc014086b7ecb\",\"/knowledge-medium/src/utils/viewport.js\":\"28b7a057f5ca7f42\",\"/knowledge-medium/src/utils/webLock.js\":\"48e0a70bed9a2280\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"664b15b6321389d1\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"bde90b179d244f72\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"d38156ccf2a1679b\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"5f2b51add49863a4\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"b243050d01612f33\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"201348dd4382fc23\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"c523a143a436819f\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"9decef8299b6edc1\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"f2cd3a53728fc59a\",\"/knowledge-medium/src/vendor/react-dom.js\":\"dfa7c7834408252a\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"bb17c1bca784806f\",\"/knowledge-medium/src/vendor/react.js\":\"36202987e4d83673\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

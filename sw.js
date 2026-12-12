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
		buildId: "ea1577c619b1-5acc013e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"7931941e017d3839\",\"/knowledge-medium/index.html\":\"7931941e017d3839\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-C-4POFOq.js\":\"fbda43d056903c17\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-DxaMsAmt.js\":\"6f97569c1e8db232\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-BvGQ-vzP.js\":\"154b81cacdfd2b85\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-BhQPNa1j.js\":\"882a212256f76292\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-CrOsGNhV.js\":\"06244d92a8c5307b\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"ea1cbbabba2c6a34\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-DFU_ny9w.js\":\"452c68343bcda7aa\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-HsRcXueb.js\":\"f33222b9efe5571b\",\"/knowledge-medium/assets/MemoryVFS-BxM2MZpW.js\":\"1408291cd09e96a7\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-3Snzb0iZ.js\":\"86616828951bc232\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Cxpc9-3T.js\":\"e5a78e49f54605f3\",\"/knowledge-medium/chunks/FacadeVFS-Dw62_peu.js\":\"dcc8d30bddec91e1\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-7FMOstZP.js\":\"7633a8f0519a3c6d\",\"/knowledge-medium/chunks/MemoryVFS-BI2FpMR3.js\":\"5ac7cffc660b97e3\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-roT_QLdf.js\":\"68145fdb73423dbe\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BEiJXA7g.js\":\"60a60a0ffaaba952\",\"/knowledge-medium/chunks/Preview-IyZxeAvY.js\":\"0a13813a86c57a02\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-C-07khlA.js\":\"537deda91f4e077c\",\"/knowledge-medium/chunks/babel-D4_-mumU.js\":\"69718d4600118829\",\"/knowledge-medium/chunks/card-ChttDORv.js\":\"9f502d1ba1470687\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-HGzBEJQ8.js\":\"fbc5e45eb1c1fb3d\",\"/knowledge-medium/chunks/freezeExtensionImports-2K07JBng.js\":\"23ec693f06e72aeb\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-BOIQ2ext.js\":\"3de08a6220be71e6\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-1Q5IAvxH.js\":\"87b2cc4ef8e91deb\",\"/knowledge-medium/chunks/react-B14Jre2O.js\":\"759866e4eb1b1e44\",\"/knowledge-medium/chunks/react-BfgiwZ0_.js\":\"7a174e7024f25bd6\",\"/knowledge-medium/chunks/react-D1mmeMN6.js\":\"d3b06428750d3389\",\"/knowledge-medium/chunks/react-DAxYIk49.js\":\"b7eee055eada466c\",\"/knowledge-medium/chunks/react-DVa0FVTh.js\":\"0416d36b87e42fbf\",\"/knowledge-medium/chunks/react-DZsJmqaD.js\":\"c05efded4d6d1918\",\"/knowledge-medium/chunks/react-Da-mL32l.js\":\"875475ec1b740c9c\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-qRnJk6w1.js\":\"14dca12e14f6a099\",\"/knowledge-medium/chunks/react-dom-server.browser.production-DsP3Dar2.js\":\"3194e76c72e614ff\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BnZKeUyi.js\":\"3eb524b192878f09\",\"/knowledge-medium/chunks/server.browser-Dl73lzXG.js\":\"36570c943dadb610\",\"/knowledge-medium/chunks/textarea-DDG4FKFd.js\":\"44f9f2149620ca2a\",\"/knowledge-medium/chunks/ui-bWEMZ6Bu.js\":\"35b0efa61d3d7785\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"4ba1b11c5137bc7f\",\"/knowledge-medium/src/appUpdate.js\":\"130848b40752bd6d\",\"/knowledge-medium/src/appVersion.js\":\"9a3b72662740042e\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"6d70aaad4f56eb6c\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"e6728101f6323a32\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"30cf55cc3271f94f\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"57796910d8160558\",\"/knowledge-medium/src/components/BlockComponent.js\":\"d517889f53f62ecd\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"5b6dd9e581e0540a\",\"/knowledge-medium/src/components/BlockEditor.js\":\"b0f95e84811dda78\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"5128d20727feab67\",\"/knowledge-medium/src/components/BlockProperties.js\":\"8ae965cba9b156e3\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"8c638797ec50a91c\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"32a50bc6d4d502f9\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"999ded6f1b7dce94\",\"/knowledge-medium/src/components/DividerHandle.js\":\"c975a063f0483014\",\"/knowledge-medium/src/components/DraftEditor.js\":\"ff07ddded29c0ed7\",\"/knowledge-medium/src/components/GutterPill.js\":\"d2d74156e0a6724d\",\"/knowledge-medium/src/components/Header.js\":\"ac2e57e4b976c420\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"5c0a00139ffdbf82\",\"/knowledge-medium/src/components/Login.js\":\"37ea1df90c1796f0\",\"/knowledge-medium/src/components/SourceReview.js\":\"cc4dd511e04616ea\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"5917ef96e4e04e42\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"999bb902e9639123\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"83ce50864a2841a5\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"23eba3d87efdccce\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"13c4df53facdcf30\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"cc97ceb5b7c5ba3f\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"ab27eb50ed5868a5\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"5d0f0330034d8363\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"149557c531e6bbc9\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"f028d658bdd25054\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"7eb26cc339f05e1b\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"025405c49bacfcf4\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"2ebd46daa718de48\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"34f5a00ccd363a60\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"179504f46a95a968\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"4d9e7235df0ff1aa\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"21ecb4296e64847d\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"5c46093fd1cc7eb9\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"4baaa993a2772483\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"b8aa5daa09b46ee7\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"17aca6a8dcabf2c3\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"a131a3faf9b6e7a0\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"af139e124200e22c\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"ee11c0c2d6ce8987\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"47c69caab51d1d6b\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"382dbfa96605d449\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"eab2d34a5b16d8c1\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"d89cd9e5529c60a2\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"ac8f2908f3ef07f4\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"3f489b349c541727\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"61693ffe7771246e\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"363ceaab53712525\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"8724f5d75747a03f\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"0865199c428698c8\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"d012d62d807171b2\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"b30ae83f24369789\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"5348abdf5a8203b3\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"2f219b30100c53c0\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"88f8c7cde5868632\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"f1aad249de76bce3\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"e32c80ea4718bb24\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"21eec41d660e1c79\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"65bc3644d0bd0758\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"1da9aa8d4f05835c\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"6451c3c61ce1ed68\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"a58b7a12e1ec000c\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"ff0c6cfe5e08aae8\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"6dd1952f46c3449a\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"b4cf76ac201f28af\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"2b220a60ad0f2a81\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"630c8cc02705e8e6\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"ea6f4b2b19575549\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"e5ba12f16ff91c12\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"b2c170ab38f6e427\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"5120982674e6b583\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"ebe03669605f5558\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"7a1118b1b4dc6411\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"929209c00b73686d\",\"/knowledge-medium/src/components/ui/button.js\":\"e1ff178917bdf99a\",\"/knowledge-medium/src/components/ui/card.js\":\"706f5591053ce5a0\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"5c984a1f50505a35\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"7931d74cf57a68e4\",\"/knowledge-medium/src/components/ui/command.js\":\"6ed76a84c9292f5e\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"aed134d9dcac0d96\",\"/knowledge-medium/src/components/ui/dialog.js\":\"b8d6168df18d0243\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"18d2a181e5c5ac8f\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"d6baa76e3ef076d5\",\"/knowledge-medium/src/components/ui/index.js\":\"48528a064b5a3310\",\"/knowledge-medium/src/components/ui/input.js\":\"d04c7c54c0dde1aa\",\"/knowledge-medium/src/components/ui/kbd.js\":\"a30ad32feb736889\",\"/knowledge-medium/src/components/ui/label.js\":\"de19036ee3e5e01a\",\"/knowledge-medium/src/components/ui/textarea.js\":\"1115022114e50b8e\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"3b1e31e831f75416\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"55ba5cba46e4689d\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"d922c09aa52dab48\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"6977197dace0f770\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"b8819bfd56a830ad\",\"/knowledge-medium/src/components/util/error.js\":\"7bd58cabd29432dd\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"46e3972c9d20d23e\",\"/knowledge-medium/src/components/util/suspense.js\":\"c0dde35f401605ea\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"39f7cea92de45aa6\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"497230b9f02d28b3\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"c08bc9587c2b18ea\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"48488d7b79d1d908\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"13180a29e4d9dfb6\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f1e855c3da4f2477\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"ab1d7be75dc7ebb6\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"ac9ce40a541b0e2e\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"aee7d2ca7d2384ea\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"ba4e5f8966abbc2d\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"6108aa3f24bf1cdf\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"905baf78057a3033\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"52eb7153921aa873\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"32af0ce855498f85\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"c536406b26d1f504\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"c8b9579f4971217e\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"3a6830ba3c18084f\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"9b9f695e4a5e8ed0\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"04f500b9684282cf\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"0bad54ea4276caa6\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"b2804fa503b83e0f\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"f1eae99260b4435d\",\"/knowledge-medium/src/context/block.js\":\"6337514c37b7c842\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"b0e2a6d9736ec87b\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"e1c38f356db79107\",\"/knowledge-medium/src/context/repo.js\":\"7b40c52988e52231\",\"/knowledge-medium/src/data/aliasClaim.js\":\"8c113d8696cf1b0d\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"e6a1552c45c65e37\",\"/knowledge-medium/src/data/api/blockData.js\":\"015970b7c8bf2bc1\",\"/knowledge-medium/src/data/api/blockType.js\":\"7ea0acaaffb23fa0\",\"/knowledge-medium/src/data/api/changeScope.js\":\"cd0cfe9457848ecd\",\"/knowledge-medium/src/data/api/codecs.js\":\"05bae7945e5ff9ef\",\"/knowledge-medium/src/data/api/derivedData.js\":\"2191845e79c30da4\",\"/knowledge-medium/src/data/api/errors.js\":\"4b2b248fc17717cc\",\"/knowledge-medium/src/data/api/events.js\":\"84da6eec496b689a\",\"/knowledge-medium/src/data/api/handle.js\":\"43ef39760d2b3f68\",\"/knowledge-medium/src/data/api/index.js\":\"f9aac8c6cd30b4ad\",\"/knowledge-medium/src/data/api/mutator.js\":\"9bbcc6a1c44b593c\",\"/knowledge-medium/src/data/api/processor.js\":\"067c7a45fe8b6b86\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"ee18033c747c2993\",\"/knowledge-medium/src/data/api/query.js\":\"75832101df890e37\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"dafe3ebfe85107ab\",\"/knowledge-medium/src/data/api/schema.js\":\"43ef39760d2b3f68\",\"/knowledge-medium/src/data/api/tx.js\":\"43ef39760d2b3f68\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"c9596d4b65743452\",\"/knowledge-medium/src/data/api/user.js\":\"e5070a3c0ef51a8e\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"8731eb3579cff2ca\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"fc83fe31062bd44e\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"101c3b40e05003c0\",\"/knowledge-medium/src/data/block.js\":\"d08bd147711c0447\",\"/knowledge-medium/src/data/blockCache.js\":\"959994e7f9d48b7e\",\"/knowledge-medium/src/data/blockId.js\":\"aa0a73068c797b28\",\"/knowledge-medium/src/data/blockLiveness.js\":\"c18d4fcdd5a08dcc\",\"/knowledge-medium/src/data/blockMerge.js\":\"926eb1d2376e687c\",\"/knowledge-medium/src/data/blockSchema.js\":\"328eb4692584239a\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"17480b522c7eede2\",\"/knowledge-medium/src/data/blockTypes.js\":\"d22514da839578ce\",\"/knowledge-medium/src/data/childrenView.js\":\"be112e7d75ae5190\",\"/knowledge-medium/src/data/clientContext.js\":\"a771ced99e9282a7\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"93d77546dfd5a6f6\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"354e75345e5888a4\",\"/knowledge-medium/src/data/derivedIds.js\":\"7b659bc0f578e914\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"c48139c02d2543b7\",\"/knowledge-medium/src/data/facetBridge.js\":\"27138481b8df883b\",\"/knowledge-medium/src/data/facets.js\":\"427030da5d009b27\",\"/knowledge-medium/src/data/globalState.js\":\"e3521cd88670768b\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"2ff9496fe3f350b8\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"278a268d4f86b587\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"4e8921f276a5ae83\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"1f074fa9e7d5617c\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"c94e0931417cefc3\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"d9fb8442b56a7c28\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"f47398f19187922c\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"cf0f0096aa00779a\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"638a0ed90054fe53\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"4afe86e2a7a89dc1\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"420446a64fc2b556\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"4290d9fe0e2116c8\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"da7af8f22056a1b8\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"f32b45f8eabab0c6\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"aeca3b995ed26df9\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"130c10b0b1315fae\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"b84ffedd9b95afcc\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"2a28815ae3780c01\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"1e3e8d89eb5bd7e0\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"3f45d31b566a0306\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"7a35a73458d61238\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"eb80773aaf6629d9\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"1af197fcc32b39f6\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"7397631478607d92\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"d5d402221c049e97\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"d80e7e2140b73cd9\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"b71aa537e5450cd9\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"141d06701d444ea5\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"98652540e352ef3d\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"f104a780d4cb49be\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"2a27edf83f62e74b\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"3e4a689d5aa0a7a0\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"627c035e1b85e390\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"910b23706435dc69\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"e89b59ffbbec7548\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"9276c6dfad6e0c63\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"8dc011246c7a1964\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0418d39abf45f8e0\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"b5c7347cd5715c7a\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"e3c9280296712754\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"b7130c6a75b14270\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"c21e133ae033034b\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"dfeeb06ab8e4d50a\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"b4c31d0bf17e5096\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"f92cc9c2046f3148\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"594de6b9bccb4020\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"6655dad72dc298e1\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"08f6f5ff0f4fc625\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"919b982c964d374b\",\"/knowledge-medium/src/data/invalidation.js\":\"63a8af0704a2b0d7\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"db8d72a08e681e2b\",\"/knowledge-medium/src/data/kernelPage.js\":\"d132e052b08c5996\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"256f7b13589d162e\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"8e60337e32941560\",\"/knowledge-medium/src/data/localDbStorage.js\":\"5dabfa59c1b17ae7\",\"/knowledge-medium/src/data/localDbVfs.js\":\"2c5ab5f166baf467\",\"/knowledge-medium/src/data/localSchema.js\":\"02a9ff3a2e43ff0d\",\"/knowledge-medium/src/data/maintenance.js\":\"6067ac1ab2c142d9\",\"/knowledge-medium/src/data/mergeProperties.js\":\"aeda1d5ceec4b5bb\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"9b4e7266663ba61b\",\"/knowledge-medium/src/data/migrationsPage.js\":\"c815caece4aa166e\",\"/knowledge-medium/src/data/mutators.js\":\"cbfe57bbc2aa9a0f\",\"/knowledge-medium/src/data/orderKey.js\":\"60052778bf178012\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"66a78e696d1676fa\",\"/knowledge-medium/src/data/outlineSurface.js\":\"a4d890242dd228cd\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"219612ee20bd97dc\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"4894530d44121543\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"0082656a25ad44ed\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"ea0643bf8f6c3700\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"6ac96bfa81f08ef1\",\"/knowledge-medium/src/data/properties.js\":\"2d21c0c16c805269\",\"/knowledge-medium/src/data/propertiesPage.js\":\"e09c95c6ae237928\",\"/knowledge-medium/src/data/propertyChildren.js\":\"2720104da73416ac\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"eb778a5be1afce71\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"f6487da815a0f93a\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"49fd0c612f9d2b36\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"75a9df5971b761f8\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"4e50c5aee3d9f87d\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"2ccae532d6156f42\",\"/knowledge-medium/src/data/propertySeeds.js\":\"b88fa9addd325873\",\"/knowledge-medium/src/data/recentsPage.js\":\"48266271b569eac1\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"04f84aa62c808414\",\"/knowledge-medium/src/data/referenceBlock.js\":\"195cf54107c0a32b\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"7ad07b18d47ed94c\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"5da90d8f063f8e9d\",\"/knowledge-medium/src/data/repo.js\":\"e32dda5933be19ed\",\"/knowledge-medium/src/data/repoProvider.js\":\"a982b8656d602e83\",\"/knowledge-medium/src/data/rowProperty.js\":\"9aba7fe54f1b03bb\",\"/knowledge-medium/src/data/searchFilter.js\":\"1fcc35840a10c8f1\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"36a62f4bc13bea62\",\"/knowledge-medium/src/data/stateBlocks.js\":\"6e553b2423bd9642\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"2e03efbd240d2ea3\",\"/knowledge-medium/src/data/structuralInsert.js\":\"51c6ba8ce5ea4ab0\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"b3c37ced89fc8e6d\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"090ac750cac56d1f\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"a7ab62dd4051adc4\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"a9589c62712c9971\",\"/knowledge-medium/src/data/targets.js\":\"e88d91e9838fc3ee\",\"/knowledge-medium/src/data/typeColors.js\":\"6ab77ac068c4a887\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"e54c284a60dac9c0\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"89d7b350deb2c559\",\"/knowledge-medium/src/data/typeExtraction.js\":\"93356208a0fcc82f\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"54e7acfcf82e55bf\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"bc0d6b9758e20ddb\",\"/knowledge-medium/src/data/typeSeeds.js\":\"144cda0686b36c42\",\"/knowledge-medium/src/data/typeTagger.js\":\"47a714ab4cf8cbcb\",\"/knowledge-medium/src/data/typedRecords.js\":\"ac64b08d699f56ec\",\"/knowledge-medium/src/data/typesPage.js\":\"43a18c1ec9a34a17\",\"/knowledge-medium/src/data/userPrefs.js\":\"d91b67e0a513f42b\",\"/knowledge-medium/src/data/userSchemasService.js\":\"f439d2823bf7036b\",\"/knowledge-medium/src/data/userTypesService.js\":\"5da681151467aa15\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"49e969d9f7e29941\",\"/knowledge-medium/src/data/visibleChildren.js\":\"23f23226e66cb74c\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"d7798415cedcc02b\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"f0d0d354a262016e\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"97eb43fda4b55d65\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"5c93bdbdefa23ce5\",\"/knowledge-medium/src/data/workspaces.js\":\"bf9706864461f94b\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"2e746a1df418bca9\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"257ad29755b76703\",\"/knowledge-medium/src/editor/atTrigger.js\":\"e99d64db2392cf6c\",\"/knowledge-medium/src/editor/autocomplete.js\":\"62e7492b45b3101b\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"c87eec800d35359c\",\"/knowledge-medium/src/editor/contentFlush.js\":\"7d17b4971be45770\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"dd6bf72555bc25e5\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"3a1345c50b3b68dc\",\"/knowledge-medium/src/editor/insertImage.js\":\"c3d3ad8c964b8325\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"82031e4fffd9b80f\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"dd874233874732dd\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"61b447bcb440257d\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"65e98dbf61dd0514\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"f54fa691d0a76e0a\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"493d8b5c1ee2ac75\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"da045a6db5e1167d\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"d3ea7e74a3d40fea\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"b7c65fa5f96a71cb\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"c023c0fb1dbdb39c\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"839bd1f93f5f1cdd\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"f4105c82359922b8\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"9e975d533965ef0e\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"8f2e2e39c310852d\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"1203889556f11720\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"aedd7284e99995ab\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"d8bf173fbf45230b\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"08a713c6d22c4a04\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"885a1e4a2f45f3c7\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"c7e3e47fb9e3cbfb\",\"/knowledge-medium/src/extensions/core.js\":\"7061e777fad0bb9e\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"500a93a8b2e7c358\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"e34dbd36780d605e\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"848f8e1edf886b4e\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"97c308a7bf539474\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"2adbe716bee5ceaa\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"82ab36c09ab86044\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"e2b55b058af43782\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"f56dbad7b7c46da3\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"ba7a86ba7868e9ef\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"c96b11304b04d23d\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"e14e4698030c856d\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"c3635b54b29c1ba2\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"ce547e326b53443d\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"7711442f78efcefe\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"b7a8c62e085684ce\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"15a4e3a8304da7a0\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"d6e517a9a2daaf95\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"b552f01caa8be2af\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"57bf24f0b746bae1\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"09409ccb3cc2d3f2\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"e8c641068b23fe69\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"37cc5d1be6038f91\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"72a0b8c565636a43\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"9b6f1fc8b990755a\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"50b7ec05432d8bad\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"5d6625d0d172d5a7\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"2cac97237fe939d7\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"37be7a7248b1da9f\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"620ec82019537174\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"89c2aa999183a1e6\",\"/knowledge-medium/src/facets/facet.js\":\"acb9b2540375f125\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"41eaf6fedcfb9b18\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"a6ea0ba13031f068\",\"/knowledge-medium/src/facets/togglable.js\":\"6b3754e09cc63381\",\"/knowledge-medium/src/facets/variantFacet.js\":\"a9a57c71167dde01\",\"/knowledge-medium/src/facets/verbFacet.js\":\"ddab95fda7b7a370\",\"/knowledge-medium/src/hooks/block.js\":\"e683f375b85e8026\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"f73dadc45cd16e89\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"8c58968f263a0983\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"55d3bbead304fa32\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"13255631d2bbc7e5\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"165134565552b557\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"13e33e9e788d2b57\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"a5a2eafd480995da\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"d0c234eea5422cbd\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"eb5668dfc81376aa\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"4420d28926c1b910\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"775bed44f190aee9\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"af374d31e1094d10\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"d044677d4f50a563\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"d2a8318c1ac5fa58\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"81d60faa7b3939cd\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"5469dbf7962d181e\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"1b809a8f7027a792\",\"/knowledge-medium/src/lib/utils.js\":\"fe06158aec024f18\",\"/knowledge-medium/src/main.js\":\"f8ebb6881d5eb594\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"4062cd4423a14f39\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"50f5e3d116748846\",\"/knowledge-medium/src/markdown/context.js\":\"013d414ef63835db\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"e75a2e8f4a427033\",\"/knowledge-medium/src/markdown/extensions.js\":\"161953811269a909\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"b621816fdbe353d1\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"8537638cff2a1d4f\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"d0d61b6446808530\",\"/knowledge-medium/src/minimal-editor.js\":\"1c9714cb671c3740\",\"/knowledge-medium/src/paste/armedCut.js\":\"5d0839421c554b06\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"41b85321198e8e49\",\"/knowledge-medium/src/paste/clipboard.js\":\"9c2b2afa04149932\",\"/knowledge-medium/src/paste/decision.js\":\"1020c890528c889a\",\"/knowledge-medium/src/paste/operations.js\":\"6cd918028a09da33\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"8cca8e87067d4388\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"e587c41464d2a5d6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"b7ed1ca841bb2087\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"a95ebc1b082d7b43\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"7c50d203873d0167\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f6d31830d52fa582\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"a143f6332f2f7099\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"0e3bb21374fc8761\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"403488af355511a6\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"369a277e72f3f8a1\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"1ffb478be2ea2723\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"b498f19a31f677a1\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"947e520b715714c8\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"ec72efd6a7204e7d\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"81f10a08d2e7bba6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"ebf61227d021f4af\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"4836899d67f73b1c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"d20657e7a4113048\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"e7e93033de6409d1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"5889492d0dbb50d3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"1614e435d66c22ba\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"e80af97cb12930fa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"e81c980adb2ead4a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"f122701bfac83d4f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"b2d8f6e9f9594113\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"ce4dad8e687c1164\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"8d872c7fe28c715b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"0d2104f8ed740926\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"11efbb5021dd8e94\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"3d04b0a7d0467fa4\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"f2c0af0def8711fe\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"f340148746688432\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"ee0b479b554fc4e5\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"894a84ae662af003\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"16a60865d26209fb\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"7b185f1254e75233\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"fd40e50e28b7f69c\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"7958b0208f8fe2d5\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"8185ed087bda83b5\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"a0656f7dcad80831\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"d0b9fdef1dcce6b9\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"c3934f0a7c2ff40e\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"9e0cb05dc0199ee9\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"69db7e495e82ffe4\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"107d96c5ab085f61\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"1c049d9ab959ab69\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"6c6aefc1384edf65\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"e91e3cb7787fa9ca\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"05ac4ed2fd339e06\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"9f6c2b061118b334\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"9fd34f51cc294fc3\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"cb33356326b62a32\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"592c4a7f9f0157a9\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"42f99d6d681fcfea\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"7ac420b211e687f0\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"39d9a97ead2f6239\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"f81bd0c3b94607ec\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"774bf95ce7304363\",\"/knowledge-medium/src/plugins/alias/index.js\":\"2069af8a153b5744\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"583420830d2b91b0\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"5e7405af498b4075\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"d60213a7e7c54e12\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"3bb58fe7683d50d9\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"d41b0f49e00d2fdb\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"5b36fbdeb2e3c847\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"6eb9b5b5975a26ab\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"37573832a6ebddef\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"230cd50d50d5b94b\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"c5ec7c1e1c348b56\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"63066207f71aae89\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"202a5ba6865c6b2e\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"c36f9627d1528e73\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"a460dbb11219d36f\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"2bafdcab57391bf4\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"5484f84a71b2c48c\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"fcb17a0c063dd498\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"a8e00d3c42a3a6dc\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"1ab011d3e0a9d2ad\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"574f560056724efc\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"d761962c74ce2a3b\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"9f6b34ea7b8f1c87\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"f152f60b3a24a954\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"6625de2c7786614e\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"f7bc59d90ed4ec31\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"6c45c3ceb2d7b9cc\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"2e06923b7f175ba7\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"230a06e88fd3c5f1\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"9e9501752dfd1f2a\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"a35525b3279c60e0\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"391b19f1404652c2\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"d918afbb1f119687\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"1cef2e7f3dac000b\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"cb222b5def01d3b3\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"f6ce8ca32cd97c48\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"ee6312170e1cad6f\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"cc384b5799f7acbb\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"eb14f3645e482433\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"7540bbd86a2c1190\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"ed867e12c13795c2\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"499dafac3560a637\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"04db47d7de7032b5\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"caa12352eb4c98e8\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"eb553be7989e9250\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"dfb5eba1463b323a\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"a93ae12f6587dc39\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"01f61944aba69a27\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"8be7743dd2b7149b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"2c520d1617e8f595\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"c0158e211445cb3e\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"8b611eae0506bba5\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"4c0936ee2488c5e7\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"12a0855e75ce2a8d\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"d3706ed68863cf12\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"04611abbd60db715\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"e6c6fd9b7a2d0057\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"f1998b9557b80c13\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ea16d6cd1457c1c6\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"d52f9a93cc2e4fff\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"ad6e06a9d0c34f07\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"4c2607e409ec5af3\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"bb701aba7861b1ed\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"0e05e3c3f99ea20b\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"6dd5c8728ab369db\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"d7febbef645549d6\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"2804a4596e976ac2\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"a9b9951fcbb5a2f3\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"10befd74540bbb85\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"1169dbdc1b99b099\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"ae1f29f1ceacd382\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"2e9843eceb395f39\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"af0c04eaf76728a0\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"a78ba19e7057b544\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"b60072c36ac31c98\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"e0f0485b2f656979\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"1c44105c89d66f01\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"534a8ad4e5f4fba5\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"74cbe8d54d41648b\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"386e7e44bf21b280\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"73866215f77f1c99\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"d15b45f301a11c3e\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"7e31df4aa2553b8e\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"4be5fecf1c3058a9\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"ea35e9b6509b7903\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"150cdca606e57cbe\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"5d38a15798121984\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"37dcfcf16af96614\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"f8db7dbd67423add\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"72759b26f838c251\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"448e75427a1c9d2c\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"749cab795440b215\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"598e8794faa47d33\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"aee89596d26a7cc5\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"e8a3e4f65481c51d\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"354008402af41dc8\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"9199fae16196f2ec\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"30aafdab2821bebb\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"b6dc9bf130a40f92\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"87d82ed330ad1f2b\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"e7f3b967511d47f4\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"77d18f47255f07a4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"704f65b96969c3b9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"0b95c380244af61b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"e2ea81b0d482a042\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"21acaff445f7b54b\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"6de10718d6df4791\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"180620ec2cc4279b\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"c8e882fc3212b213\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"23a70b5b085925cd\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"70d2efb058c5e09e\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"e33511740c692de8\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"96087c672f499f97\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"039ee942fe43d6ee\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"40cd8d914c59fa4b\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"a873ff9543d7b945\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"516ef4d595ace2f3\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"42d6b2c6fa01d966\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"90bb4de8ad1ba949\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"3c0ab1b05449ba2d\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"e9267ed31679faa9\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"52295fb4691ea4dc\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"d3bf7d189c64e07e\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"794aad7e715515e4\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"dfd42415e51f4e7d\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"5fc4689eed58d2df\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"79c1ca8349395056\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"f7de4529b1051c44\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"985cc110101ea9ec\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"2898c6acc5ac8f85\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"5487b3319175bc3e\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"4d9c6ad9c5827b0a\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"5fd5bd788dfed488\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"8a8866a66de92bbc\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"03e664d1ba533a97\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"1891ce99a9ec0592\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"fa36e993c2bc12f7\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"daa0225283a46659\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"a910b9f1ca531c53\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"a65a617359750d7a\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"269e73a6ee230ac6\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"fc27bf7c0efe6ff0\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"dc02d9249507bfe4\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"487dd09a4b0fa83f\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"8d9e9a32d52e2bbe\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"e0026b44d3545e05\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"5cdbe2ff1ba88019\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"de9cc360e3b55153\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"a7820d1eb7a80709\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"8d2db2fdc6c9e74c\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"11eba7b8b408b232\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"6bce28014a356e0f\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"dde95b9171b87257\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"d8b819f67c67529e\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"de446a57ce080fd3\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"185be6fa5e7af672\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"bea5f6276fc3b958\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"f3184f71213b1106\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"d8b5a39d6f0c9c6f\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"f6a76d4dea743137\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"b99e8fc7b20f068c\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"6f4a9879219b1ddf\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"70e131097800e93b\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"9ff9382b13f6f817\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"2a6786b050d49019\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"75ee149c9196b475\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"b0b4e9f2a73ee3ed\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"1d3df29173267015\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"368a5f28d88678ca\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"860d35c870204847\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"e17299ebd31a15fd\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"7f9696783e0ca687\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"db748b1f56580075\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"1f2360a4a8654752\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"88b4ae6a08ff5f48\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"24239077438e6c3e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"4082ec33aab62923\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"076cfe231042c33d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"ae11832e11ab26df\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"9caff58c7ebd5894\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"b496ba12d0ef22bc\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"c7c2d198b24b38be\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"b2818a11428f641f\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"c8c65d421c1dcfb2\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"bce5a2aeaaa2d94c\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"c9a1eb17bdd7eada\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"4935ce08cfdc7f57\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"836765675357f70a\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"5032747f4be27004\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"15820b81a7a189a8\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"b20595e67cf89dc7\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"cc9e1163aa8f9100\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"925cccf7c3cf05a3\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"e757226382edbe30\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"239f41cf57413d11\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"3e361dede90ec37b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"815d0adfc110d1cf\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"f25fdd43d5255f3a\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"71c190f8c70f41e3\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"a79af17b042c5d23\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"6d17387f8823c461\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"5e81cb03733bd790\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"f0a5c938b2b12bce\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"607ec7cd70a3a8a4\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"b3e7d1942ae0a4ca\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"3a4c1530976d70e8\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"bc9b9b2b0aa17557\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"3bb5a48d5bb9ea7f\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"fe7197f588e52a45\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"87fccd3ee1b458d5\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"324a423856f977f6\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"3a50589683d30bea\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"aab76e237c8b588e\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"642f6efe50c3cc0a\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"00b9581750e89f50\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"10c2a1ac3a2f2505\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"f32381c6255bb28e\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"557bf047f82bcfd4\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"04da1382592333a0\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"a0d30c071cac190a\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"da8424e243f84603\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"9dfc327c5069e53d\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"c77032351b75e5e1\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"471107812cc357d3\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"2b233a68da947f3e\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"ae246654b60e30bf\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"d7da84b1509d5453\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"80d698c6fee94a94\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"c917062835443789\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"28f60f4fc6a7cf8b\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"a708779f8115dd30\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"5102a2f4026e7a40\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"5500955c583cc7de\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"6a5fca481d949708\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"f7bb24d31fa3b8ca\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"8e8a1e460459678d\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"9f21364ebb88f76b\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"c4abae9d17d2a9af\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"00ed2510f5309e7e\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"7729012228c89fda\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"b6575e1167b51b9e\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"c45df55295538649\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"b1945953bc02d723\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"6aa084d50871aa6a\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"88e7f99b039930f1\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"f03494fead932599\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"8cccc3f0fa2810fd\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"3baa515dc9b01a4c\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"687536874dd2730c\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"2f68ab4eb53a18db\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"0c480022878f7626\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"615e8831df27d4fc\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"ef9b284e4a95779c\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"27bec0e9035e087d\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"61bc06351d7794f1\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"4c2964375c4f2553\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"f8d2c0445435c8da\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"751628a28c9c43c7\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"53dc39ac1fd71a95\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"8877bd77596898a0\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"5d8e47933820b264\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"ae958434846c11ba\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"f2cf6d4b881a6f42\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"29a0ef271b533b80\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"029fd3e8c1bab7a9\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"81c51c02c42c10b5\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"6e70b1a8001234a2\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"8b2e33682f056328\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"c61d1630c473353f\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"4e0dc87f712f4ead\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"4d514a3a413cbab1\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"320cc9018ec82a84\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"f2b026f841ab3fba\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"eb5141dcf3baa2d3\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"5cad27e48662aa61\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"df5bfd09d706f119\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"e07546ba916edfc9\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"629d475ac54bb332\",\"/knowledge-medium/src/plugins/geo/index.js\":\"6979d3de60d9fd71\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"ef9f8c63b3a8a3ff\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"8b951308aa4a8e81\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"23080d33041ab02d\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"affa718ed97f0180\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"4efa0f636948a158\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"4d3e6c2c345570eb\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"4732ed139630f934\",\"/knowledge-medium/src/plugins/geo/query.js\":\"f6cea80037595f5b\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"e291e64186934d30\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"40fd89ab514871a3\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"98f376af5ee1caa2\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"767f4206228a9d63\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"2043b236f5b4f13f\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"ee82e71644456799\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"c3790e2df9ca3b24\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"ffb563ec260038c2\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"26745b65d7915686\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"08002fad0fd370e7\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"0e63a22736fa6452\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"45a68675df7edd1c\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"778151fcdbbd8f38\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"32d4b443b8a8b0f0\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"06aa22172d988ebc\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"100344ec86a6a5a9\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"77b767afaeeab94f\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"604e40de11758da6\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"ee414cf2488e7d7b\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"c968dd7801152f39\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"c01478bb8441c50d\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"ffcafa798b13e158\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"5251b019c88166d4\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"8ba7245fdb5c1a1c\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"f3701d0924f5a160\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"3101eabb19f739a4\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"765e1082ab0788e4\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"34dac3c3a9f1ce7e\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"0312b26716285124\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"9cac8ada414686bb\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"ac1929b0b47b8cc1\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"655aa271554c4864\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"f36094a632af2499\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"f02268bba89ed59b\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"2f691d5cb75df878\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"e78ea213e468c81e\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"d5a6b2203d6d2ca2\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"c8aff76932bc51a1\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"0dc8492d96e84bc9\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"1a3b81599cb9c62d\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"c5ab96edddab00c9\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"2f43845a4fe819e5\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"ec1b0ffb60b9e1ed\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"1266e42ea8f53b11\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"98045fc9f8599f1d\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"4b7fdb024475e8bf\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"aed6340ee1a7d30c\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"b6eeaf65606042a6\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"72d0700fb08b8544\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"e024961e004ecec8\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"fb84e9fb8d91c867\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"2de58dbdd4b96872\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"defa22af04ba7d74\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"7877f517895e4d6b\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"3d1f328ef2a90c33\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"40a3e1cd1a028406\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"4d2ce4c51b1ed796\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"3ef97c005615a4f6\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"9430839915e6b553\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"e7d617084173a447\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b2881879c3d58454\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"a26157aa30160260\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"3612528e498d4056\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"0ee80f328e914602\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"694ba86b11df24b8\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"a09fb06433f019e1\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"96bef0fa2c3bda17\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"89455919406db57b\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"2974d779c648c668\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"939382f50169acbd\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"27e1586f5137c8ff\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"63b7bce3ed0a26ee\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"5e1f64b894b9e8e2\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"4fca452ca56482b8\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"e42a91b336a83e49\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"da739ce5f2c21c34\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"d798eb6543c9d647\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"e1fd697599de4578\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"1ebe49dadf660638\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"d0636a94345374c3\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"501cc380cd019cff\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"b8deb29a3208dd72\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"2b3fc5e803b204a3\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"b2ece3ae208da28d\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"bd6c0b10db5c2e0f\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"66c2394c90034ea2\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"f13daf24cd789d1a\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"88451d0fbb12b8de\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"fc0150ce3ecc8b0d\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"8184a99143aea984\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"2c47e0b6c60539e3\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"ef8667e825914ad6\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"bbda809ff42e3d52\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"7a96a6c0117b6a1e\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"bec8829d296313eb\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"680a99cdb389e87e\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"730adbf5e4d6564e\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"0f8e0b5dc00ad155\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"ff054bfc83efccc9\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"3c47102b3a76dbe5\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"29d15cf6d3217e9e\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"9d3fc6d446f23883\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"efe5d77a7005d2f1\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"9b95400fdd2ba53b\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"24485675d70a38f4\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"a3184afb007fccfd\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"67f7fc8eeb8aba49\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"53c1539b85c3181e\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"357cf466e61d913b\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"223e788a611aac50\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"c811955e3a3823eb\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"9db354f44d602015\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"815eda29c71d66c2\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"f6b9f7f0cae16f7e\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"ca52bd96737859e8\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"d31b19c4f4fa43d7\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"8fae0965bd260dd7\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"d535fc12ed0b3b1d\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"80b769bf8aa3a4f3\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"4315f77c6e491bc7\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"d51093e421ef72f1\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"741542bd68b8aed0\",\"/knowledge-medium/src/plugins/recents/index.js\":\"1d3b5740a0f3ceb2\",\"/knowledge-medium/src/plugins/recents/target.js\":\"d7ae6418a63487f7\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"32e746a56c417594\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"5052d1e95066f8c1\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"ac5f949b363d0259\",\"/knowledge-medium/src/plugins/references/index.js\":\"8902443bdcc31034\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"7d0190a9d71dad58\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"5f4995dc749c7e34\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"e12ababc6f77dc9a\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"d80512b214f0b8b1\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"07cff43ec576ff73\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"4888d8522096f418\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"1ea65de28f41ca28\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"28285db2905dae3f\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"4e8b1f787719f0c1\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"24961b3619af16d9\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"fe2d8b2348440947\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"81e65fa4962be1db\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"f06140a2369a031c\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"7f609d76fd6ad0f5\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"8126347830de42ef\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"212dd84d9888658d\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"60251c700f1f5117\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"62a6419686b32f4f\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"3b83801567b72c16\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"c64aa873bb7460bf\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"a7bfe27ceefd0f3d\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"4be4230c778f3e87\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"f9525f323d9ab023\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"8e0b400871675591\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"e5159ae219040323\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"8256b65f562c35cf\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"cf9125089d12547f\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"a35f2f14a959b877\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"cfece65396885ed8\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"5697c17801e3c54d\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"25a13ceb27570652\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"6e4e37effff41728\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"734402408754c505\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"f453ca5fca5e4e15\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"2ecc3e3b361cfb8e\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"51d227fbb26cf7d6\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"7bd282f2c35353cc\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"3a53454bd534147a\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"0f9d63e7a48d1b73\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"f417cec27e02ab28\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"1cc1b4b7d43f1de3\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"050c4a81b6e1d85f\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"cb776bfd6e64a11d\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"be1bd0d6536ca5e5\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"11187ab577080ce9\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"dc81ac3620f7caaf\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"70cde69d0fdc7cb4\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"2a89c51b441368f0\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"97a48f5667fa0ab6\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"c2ecd0d5339ce780\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"cf348a584555ba09\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"074f52c11473b903\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"98864f45e5b1fdd6\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"8e153214ced00495\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"3f66ef67746e8ae5\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"1000ebd219f78fcf\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"3faf46e374e83c3e\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"dbcd06bc04efe428\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"419203bb1c45d41a\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"b5c2597710216097\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"3495043fe790f528\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"c32bf5849c6326b8\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"994b96a8f925efe6\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"a3be582e28194206\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"f9ad2370a9eea88b\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"442b62fa54b0762f\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"6abf82943252ca1f\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"0a638a2923583cb0\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"8aadef5ba05d4736\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"65621b71889d9ce0\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"38fab4517341a5f0\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"22d0176a47ee0a2f\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"4e24c8e913cac7c7\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"4b1a4886a74fb2ee\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"8319f88b6155a4e1\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"4665f7f6deab8179\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ea57283ab64ed7e0\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"6163869f0719f029\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"f93ad143759a6f52\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"2f7c8627de67d17f\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"b737ef7a1d9a88a8\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"c02ac336a9d1e27b\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"86bae9ca96facffe\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"a3373075397ac3f6\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"af4ee1cce1cda721\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"7557b7ca5263ccbc\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"935173d87bcc1e19\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"263fed7821909fb4\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"80b4d74df6f9834f\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"d5418ad10c454f08\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"e3b2695d5060f6d4\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"71ffa257bab39b47\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"7ec71a56501ab0b8\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"dc2b8ea876c498ca\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"363e982f250b87d5\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"a6a634502519a2c2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"a2ac70d8a2359c20\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"1338fc04f638a2b7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"ee38e906c996f7c8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"e40d2c6284386f14\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"a74b493748f78b8b\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"4e6d6afc1468e9f0\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"422b4003795f159d\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"aad3fdda40405705\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"50381e5426982395\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"d4ec552fd05b04dd\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"9f5bf7f84fd83082\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"d3ad20a1c9de26e7\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"6f0f9140a904b71d\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"237bf644cdb35858\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"56cafda1cd7842a3\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"dc22d8d6b3c50737\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"afc52e4a29627e5d\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"435b8960dc59ae1e\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"7ebb9c2342315427\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"9a249cd93f797089\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"c1ec3e9a6c34ef93\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"6593b4c812533efe\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"e357ccd5239f08e0\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"42f76f741fcf13e5\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"5663a2583291d025\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"b9dcdcc88e023416\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"890af94deded6f12\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"286e371363994820\",\"/knowledge-medium/src/plugins/tables/index.js\":\"b9eedf42d7e8d7d5\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"c652d264d06eb8fd\",\"/knowledge-medium/src/plugins/tables/model.js\":\"d7721e6e6c7e7dc5\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"e578caef7c958d78\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"8ee4ab3cd54f64ec\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"b8ba33169b36163a\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"bee04e82f5418a21\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"442d198d4935c4cc\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"1d82e78043ba0ced\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"addef5ca99e970f7\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"72dafc14e630f707\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"8376cb08a5f7f767\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"3bed392e6a305998\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"191b6040526e96c8\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"b9ff56479855a8b9\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"6a23f3f91a7d5fe3\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"db60bd464f3fe95b\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"7314c53048c57189\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"16f052fe483820d6\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"38834438449fe0dc\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"013fbac28fad50fc\",\"/knowledge-medium/src/plugins/todo/index.js\":\"892cabf01fc7b31e\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"11a8177b55fe04e4\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"6a3cb43dd9555e1f\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"1a5c863eb6523cf0\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"1dcef112e591b6f9\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"a2c2938056b7f331\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"7d4a4bea88a36a14\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"88bbfec0a6c59ad0\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"2dd485cd56d6ba88\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"fa47796e81791253\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"3005b6c8356d472b\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"85439ae19676fc08\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"07495c6f7afd9408\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"07302251823d0506\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"e60e356dac0dc81a\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"7fe22c7eeb8690b0\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"58b8567a7e432797\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"544cf04a8c67e0c9\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"4c470782272f581a\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"0d76989b3d39a535\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"c0cbe2ee0640187d\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"e337272a4d77a65a\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"b0bb26fb578bc870\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"c03b1d8040bbf810\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"7dab734e7b4e430b\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"dd54d3e6394ec1aa\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"8774a4ceda71ba79\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"b6a4fb98b83ab0c6\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"3144f9526cc50832\",\"/knowledge-medium/src/registerServiceWorker.js\":\"ea6838753ea36a91\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"edb9369eff023a54\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"270d37b26751c5e0\",\"/knowledge-medium/src/services/authStorage.js\":\"eed77415dc1949fd\",\"/knowledge-medium/src/services/powersync.js\":\"104204b9dd0a3779\",\"/knowledge-medium/src/services/supabase.js\":\"6a3354b8d70a7f4f\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"52d944bebfc9aba1\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"2f872515f9d0aa3e\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"f5158c8b68137ccb\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"879357494e689257\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"c1760881ce448899\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"5232fb455e9b7379\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"0ca13950609b21cf\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"16a761736d787ca7\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"eb7f15b537f62ef2\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"249f76b632309b29\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"b3aca7c5de58bb7e\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"95dcbc60498a96d4\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"9d0e0c7ee5ef1bae\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"fd32f395f3f68985\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"91ea1c21165ea37f\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"89cd13939c213a0d\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"464a57cda1dd11ab\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"67b884c1a0aef36f\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"6503406a8c7e78fc\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"f6931b3344be54f0\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"6f3bf34b4d5158ea\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"e112d059c3609000\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"5b77cac98180814b\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"55a50d08e7f7d4b3\",\"/knowledge-medium/src/shortcuts/types.js\":\"3fec1ff5047afc5c\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"a105db01cba014d2\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"9071b69c38cab422\",\"/knowledge-medium/src/shortcuts/utils.js\":\"764a0ec8e347f0fe\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"9cf3b712e86c7bd9\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"28119a302307a17a\",\"/knowledge-medium/src/sync/byteTransform.js\":\"2a1b68c7a3b1097b\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"9fb868cd1ca906f1\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"c232d33caddeadf6\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"6960f4f13bd438be\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"df1965ad716c5a9a\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"860e9ea20f26c56f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"2be9ef7a316a984a\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"0cc4d8eccd8e0592\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"4b1b865ccac4664b\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"3aa4e4d7eb299b09\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"1cd6f297f12ef79b\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"039cf09e05db5893\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"5e707822a2419819\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"2bbee729634e8ef3\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"bc4db6d1a7e4738a\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"c133526ac99e02ca\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"9b3899a3b82daa54\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"1339e606adb906b9\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"a951b55bb0b627c0\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"9da1f83defa2a39c\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"ba2c9974b0e11762\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"a03858d1e5cf1b3d\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"244fc38974f300e9\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"0aeee2a3dc569c27\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"7f4ec80ff927edcb\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"c2d008e6b3074e87\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"c05420694d3bc3b7\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"5da49124cd397cf1\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"ea144f72bc47dd11\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"58e1fabc790bbd60\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"01ff59da50909ae1\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"3781b3a8de4c5214\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"c9183c11567927a0\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"5b5695c56c336b59\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"a92fa0c271274dd5\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"df008e6824881150\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"4a1d6311533b7801\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a198ee74e68badc5\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"2c10d04faf3fac19\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"afc14072ffaeddc6\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"aca0845bef28c851\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"932395775fdc39b5\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"2c0cd0d4ee3d61fe\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"fb37d8b76cf1588b\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"b2a165b2ff6db320\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"1212fd0ad29dff87\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"2b99b0b471d504ab\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"5b0f41d071e37672\",\"/knowledge-medium/src/sync/transform.js\":\"4ecb65ca65e949be\",\"/knowledge-medium/src/themeBootDefaults.js\":\"f54a33eea4b26eec\",\"/knowledge-medium/src/types.js\":\"d6ee48cd00ace378\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"2994c81d27b3c54e\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"701158ef657e7932\",\"/knowledge-medium/src/utils/array.js\":\"2844d5d75a7471aa\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"d54334dd4ccda4b8\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"5305d6492345ba8d\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"9164646fb1f5642f\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"7c583a82bb7df791\",\"/knowledge-medium/src/utils/callbackSet.js\":\"6288a88dc62e529f\",\"/knowledge-medium/src/utils/clientId.js\":\"21511e50560db081\",\"/knowledge-medium/src/utils/codemirror.js\":\"41c040e596bda7e8\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"d65811cd824c40e6\",\"/knowledge-medium/src/utils/copy.js\":\"b9e3577a2e7dcb77\",\"/knowledge-medium/src/utils/dailyPage.js\":\"07cd8a5ee331c775\",\"/knowledge-medium/src/utils/dbForensics.js\":\"05a4ada2dc22a47b\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"66506470b0444983\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"60d4c76e160f0d4f\",\"/knowledge-medium/src/utils/dialogs.js\":\"41df2936d418e90f\",\"/knowledge-medium/src/utils/dom.js\":\"a3574ee99ae23186\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"040a320b7eb0bd59\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"8515bbf5e934c612\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"0f96df7aa7fc8b5d\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"14595065304c966d\",\"/knowledge-medium/src/utils/flipSlide.js\":\"c4de55d4180d6c9d\",\"/knowledge-medium/src/utils/fnv1a.js\":\"17b279f92849c2dd\",\"/knowledge-medium/src/utils/formatBytes.js\":\"bf468f0f0b3589dd\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"ca7710e60d9fa030\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"e82408e0a4ea5e37\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"9b07503c2e14da45\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"9855b21a5f0a7464\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"73391f133c32337f\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"02294d761b0a1e06\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"2cec648142d7ab9b\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"2f9779c42f0edac4\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"bd5742a2a0909a83\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"2ee055744d261a8b\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"d5872ef551fd2043\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"4dbdc429faaa8491\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"0b319ce89c7561fc\",\"/knowledge-medium/src/utils/markdownParser.js\":\"2e9496b5ca7ac66c\",\"/knowledge-medium/src/utils/memoize.js\":\"a1fccef6560c8dff\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"2e1fa495f1a0de3f\",\"/knowledge-medium/src/utils/nameList.js\":\"42977158d806eda4\",\"/knowledge-medium/src/utils/navigation.js\":\"d7b150f3e440041e\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"47905d6f77b75ca0\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"49da8f64a2b93444\",\"/knowledge-medium/src/utils/panelClearance.js\":\"be787eb467b02ce5\",\"/knowledge-medium/src/utils/panelHistory.js\":\"5ae59c1fe788a9cd\",\"/knowledge-medium/src/utils/panelLanes.js\":\"075dd49eea1e390d\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"1606e2e6e8b01d13\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"f30cbed8687e7166\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"4a14a152218ce5ae\",\"/knowledge-medium/src/utils/platform.js\":\"147caf544c5dc0f7\",\"/knowledge-medium/src/utils/pluralize.js\":\"c55ce793a389214a\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"51a4e1bee20235c3\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"1658f9c9f36d2212\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"ec3fa21de1536513\",\"/knowledge-medium/src/utils/react.js\":\"a00003b0bada58d4\",\"/knowledge-medium/src/utils/relativeDate.js\":\"5a408eefe53b60df\",\"/knowledge-medium/src/utils/relativeTime.js\":\"55f9eae91a605f22\",\"/knowledge-medium/src/utils/renderScope.js\":\"ee64345fbb8cb3f1\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"b91b30fbb6a5f830\",\"/knowledge-medium/src/utils/routing.js\":\"010c0caf73885c9f\",\"/knowledge-medium/src/utils/safeMode.js\":\"450bd8bba0088aa3\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"eec534665b0b3831\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"39d67c69a1864649\",\"/knowledge-medium/src/utils/selection.js\":\"9ee67443db32b632\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"23e529d0e67b84ec\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"28fe549b595fef8b\",\"/knowledge-medium/src/utils/state.js\":\"a061077eb51ae8bf\",\"/knowledge-medium/src/utils/string.js\":\"77203e463bd8498d\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"96cf924baaa77590\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8e1260fc2c5f2e1a\",\"/knowledge-medium/src/utils/toast.js\":\"4278bb07135b396b\",\"/knowledge-medium/src/utils/toggleStore.js\":\"eba1576630f77160\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"dff4945cff4584e7\",\"/knowledge-medium/src/utils/userActivity.js\":\"676c00c698ebee73\",\"/knowledge-medium/src/utils/viewTransition.js\":\"1c5d9a84d84c4131\",\"/knowledge-medium/src/utils/viewport.js\":\"69613cb1b0f97f24\",\"/knowledge-medium/src/utils/webLock.js\":\"da5926434cff38d6\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"3c3ffc2a9a81e299\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"c64889c4fbd960ce\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"22e5af72419c3e9f\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"0f8246561b1137d6\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"743295328a0fec3a\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"7b53d20dfdeb41c4\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"e568efd7c408e89c\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"f4c66d601644cf7a\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"d621be2113c13325\",\"/knowledge-medium/src/vendor/react-dom.js\":\"12ee67cefafd9ac3\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"e8612af7f88cedaf\",\"/knowledge-medium/src/vendor/react.js\":\"ce8ff6e754c17cbf\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

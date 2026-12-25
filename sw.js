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
		buildId: "8e70a27d605b-667a3295",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"32048519922a974e\",\"/knowledge-medium/index.html\":\"32048519922a974e\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"b9922bba9f028869\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CUYIO-BV.js\":\"22c91c641b11c118\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"874a4d0b7024aa44\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Cp4SCKkO.js\":\"cc850e7a1ffd1a01\",\"/knowledge-medium/chunks/FacadeVFS-BrCNn-DV.js\":\"ecc8ba89891aac0c\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-C7QWTzz0.js\":\"c2e1ad2fcc038143\",\"/knowledge-medium/chunks/MemoryVFS-YNFu1Ycz.js\":\"68b2eaa021a132bb\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-Cg6FofOE.js\":\"afb64a0457b1e56a\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-CaIGpN7B.js\":\"75f4cfc56be6c02c\",\"/knowledge-medium/chunks/Preview-VhF1-GHt.js\":\"00ebe2c608c80089\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-C5znAcOA.js\":\"5559bd44190cf1f9\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BtmboyUh.js\":\"3a1e81de5066d59e\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-B7rSbE46.js\":\"964d8b93e3086528\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/freezeExtensionImports-CBooruwJ.js\":\"0cd4db1695cb0343\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react--vvN2ssm.js\":\"1d0ade1708b11aea\",\"/knowledge-medium/chunks/react-B32-foe4.js\":\"8262852ce3749103\",\"/knowledge-medium/chunks/react-D8TnubvD.js\":\"697f0ab86c106aed\",\"/knowledge-medium/chunks/react-DBJLllkK.js\":\"dc68e7416b9a3511\",\"/knowledge-medium/chunks/react-DMVnbfMR.js\":\"5061a335c79f0682\",\"/knowledge-medium/chunks/react-DXyOpVWD.js\":\"f3e7a5a145739536\",\"/knowledge-medium/chunks/react-USrM_EMW.js\":\"eb969521e23c845f\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-eJzu9YmQ.js\":\"de456997a51e4466\",\"/knowledge-medium/chunks/react-dom-server.browser.production-nzFkSfYA.js\":\"a28c81e907426eff\",\"/knowledge-medium/chunks/react-dom-server.edge.production-DTMa7AJQ.js\":\"bee928a741bebfd6\",\"/knowledge-medium/chunks/react-jHjxSw4I.js\":\"a9018ff7caba57ce\",\"/knowledge-medium/chunks/server.browser-Bh7fe7gM.js\":\"57b807d272b8dd81\",\"/knowledge-medium/chunks/textarea-BTCBkTDn.js\":\"962a34810ce05fa5\",\"/knowledge-medium/chunks/ui-Cp-X4FI0.js\":\"9c140238d29f2e79\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"7e1690dfeb384c9f\",\"/knowledge-medium/src/appUpdate.js\":\"a46d9a91536da7af\",\"/knowledge-medium/src/appVersion.js\":\"5991641225ba93cd\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"6fe87dfb14139fa2\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"a2baaa7a986bb4e1\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"c6541b9db4346568\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"591ea44bcbd576bf\",\"/knowledge-medium/src/components/BlockComponent.js\":\"2b1dcbea0c682aa9\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"ab40f491b5f405e1\",\"/knowledge-medium/src/components/BlockEditor.js\":\"69f8746d40237d4a\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"085656aa1f4bcf7e\",\"/knowledge-medium/src/components/BlockProperties.js\":\"88a17a928c59e378\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"fe1cfa0849824076\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"da01940d3c168784\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"1a6dfa49a3ea30a9\",\"/knowledge-medium/src/components/DividerHandle.js\":\"a7ae1e65fd171191\",\"/knowledge-medium/src/components/DraftEditor.js\":\"250faccaacdcc4c5\",\"/knowledge-medium/src/components/EmptyOutlinePrompt.js\":\"752f523e612d1e1e\",\"/knowledge-medium/src/components/GutterPill.js\":\"1a6c510a5d3263ac\",\"/knowledge-medium/src/components/Header.js\":\"a18927c1c927e377\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"e058a28892e2ac61\",\"/knowledge-medium/src/components/Login.js\":\"4357668decd2be8f\",\"/knowledge-medium/src/components/SourceReview.js\":\"e95741ff89cd54c6\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"85cb4618f585604d\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"d060890fcde25aeb\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"deee8c6590421fdf\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"325935c117c94ad9\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"057dab0981392ad8\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"09714e6206c56c7c\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"4a51c75c178ebbce\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"c0937b982f781db9\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"4a01fb84f3faf202\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"cd698c742160af11\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"34f9bbc1b1bfadb1\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"656e26b1ecffd943\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"cb419d88fd49f971\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"2eceab0dcd1759df\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"9707bc41e9ee4b46\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"7ceb814243147f57\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"943d5410e041bea9\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"63908ce3ade3a3ea\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"e91315715dc818ac\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"d87bc9da59be30b5\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"c12e5e7f8f519da4\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"cd77cfb152b8365f\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"a24fff7761efa5e9\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"dcb7f0b920a59c91\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"c3aa347926c41d5f\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"df0ee447f5dc607a\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"144c38c1082f9e75\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"5eeea94af9f6cabf\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"4ab8329f15ca01a4\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"0624e508e1206ff1\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"f6fb5e9097be66f6\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"ef7ec727f3bd4ec6\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"c1cfc44b83b2515a\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"10ac42f3608ed498\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"4b184a4e178e7e82\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"95a5d00d367a856b\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"9f529ab4865ffc44\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"b46f11408e77f801\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"6c4d36370d02f6ce\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"cb0f32dea650cc52\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"b3aafa1a655af19e\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"958c7229a5958062\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"42350cd45e328899\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"ff3f9c8372517c29\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b9fe676fc3d42a60\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"8b56c9db468a661a\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"90971dca2b779596\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"2319259049eea37f\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"66b0cd418c7ad36b\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"ab46d5500818ade8\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"ccab0263868785c5\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"150967b76cd02de9\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"4e5cd68bf45e71ec\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"a8e70cb6292c6ddb\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"5c094773a0e759c9\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"2fdc86966ebed453\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"f5925b0290328073\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"baf0e9a4bf18df84\",\"/knowledge-medium/src/components/ui/button.js\":\"4309450f3b8b607b\",\"/knowledge-medium/src/components/ui/card.js\":\"5a5b31b6987c9bbb\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"202421ff9240dcc3\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"114d53000771016c\",\"/knowledge-medium/src/components/ui/command.js\":\"6cf298565801aac5\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"60d3527d6d0c3d99\",\"/knowledge-medium/src/components/ui/dialog.js\":\"d8eb716b86b1f059\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"bfe584f7bf1af054\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"41434548b38408ef\",\"/knowledge-medium/src/components/ui/index.js\":\"cadbfb029be6c482\",\"/knowledge-medium/src/components/ui/input.js\":\"9a389e3abc993a7b\",\"/knowledge-medium/src/components/ui/kbd.js\":\"4ea4ac14e328b859\",\"/knowledge-medium/src/components/ui/label.js\":\"540a0cd496ee3b09\",\"/knowledge-medium/src/components/ui/textarea.js\":\"5a75bc2f310c4912\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"5869d2cc7d39768c\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"c6ece56d0ee815ba\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"5114c52e825c3a3c\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"0adf9ffe4da35d8e\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"436ddec28c11d959\",\"/knowledge-medium/src/components/util/error.js\":\"925083172978df3e\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"b15a4f1d2c78db2c\",\"/knowledge-medium/src/components/util/suspense.js\":\"9977064c2db0e034\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"e24522a5f010ce0f\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"4200faffc62f72e2\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"08f565a1d69cbc57\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"dec99759019793c1\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"4355e4fbb5688f10\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"1addd1db29802036\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"4d7d1747370f9891\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"a57bb2385ae824dd\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"8c6bb2fb148ce19c\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"6a1d2009b12dde86\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"cc74f279216ba3da\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"034ce80a96f67bc9\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"5ce9e710dfcedaeb\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"04d3830832479feb\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"33e04254ecd6585d\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"88d6c60b2ef6d660\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"dde11b68618d13d5\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"4a5a4dabb0514629\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"b5787b3c5c056bee\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"5b931bbcb8426c94\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"56431f815effecf0\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"9faea5e087bd132f\",\"/knowledge-medium/src/context/block.js\":\"e5d78a0a9e5396fe\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"055a0faae6580873\",\"/knowledge-medium/src/context/panelControls.js\":\"734c0f7268ac0347\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"f17cd3d7d77cb6dc\",\"/knowledge-medium/src/context/repo.js\":\"7883c503a5208e14\",\"/knowledge-medium/src/data/aliasClaim.js\":\"e5f0142ad2c844a2\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"f31d9de98ba13654\",\"/knowledge-medium/src/data/api/blockData.js\":\"09b2dc0905c8b8ac\",\"/knowledge-medium/src/data/api/blockType.js\":\"cb33893302f17509\",\"/knowledge-medium/src/data/api/changeScope.js\":\"ab391f51b4eb19d4\",\"/knowledge-medium/src/data/api/codecs.js\":\"ac1019e0708a9d54\",\"/knowledge-medium/src/data/api/derivedData.js\":\"68ebe6b56b40cd36\",\"/knowledge-medium/src/data/api/errors.js\":\"1a423a8b98fc1461\",\"/knowledge-medium/src/data/api/events.js\":\"21347335e14d5d50\",\"/knowledge-medium/src/data/api/handle.js\":\"91fd2c983ef4043a\",\"/knowledge-medium/src/data/api/index.js\":\"2f65cab1c8a74f8b\",\"/knowledge-medium/src/data/api/mutator.js\":\"3fd00b049217fd4a\",\"/knowledge-medium/src/data/api/processor.js\":\"6056935726bdc81c\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"f10fdd2153cd68a8\",\"/knowledge-medium/src/data/api/query.js\":\"a569623d9b835ed1\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"51b0035099bdb677\",\"/knowledge-medium/src/data/api/schema.js\":\"91fd2c983ef4043a\",\"/knowledge-medium/src/data/api/tx.js\":\"91fd2c983ef4043a\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"b2f0d6866adb808d\",\"/knowledge-medium/src/data/api/user.js\":\"b5eccb1c7f8a7da5\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"6f69bf7df774c998\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"1df5a0781b0ee41d\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"780c787b21d46b21\",\"/knowledge-medium/src/data/block.js\":\"0150af1d5cc63a00\",\"/knowledge-medium/src/data/blockCache.js\":\"ed713237f2d31f8f\",\"/knowledge-medium/src/data/blockId.js\":\"013c5058889c95ab\",\"/knowledge-medium/src/data/blockLiveness.js\":\"faeb4046fc47b85f\",\"/knowledge-medium/src/data/blockMerge.js\":\"2f357f73b1f2faa2\",\"/knowledge-medium/src/data/blockSchema.js\":\"cfca06abb1422889\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"d8477c9712160b9c\",\"/knowledge-medium/src/data/blockTypes.js\":\"0dffbfd0f454e514\",\"/knowledge-medium/src/data/childrenView.js\":\"7fbdf7171d0bdabd\",\"/knowledge-medium/src/data/clientContext.js\":\"66509be657dca8bb\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"ea9ff1eb7a499c9b\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"e7da586e6deba3a7\",\"/knowledge-medium/src/data/derivedIds.js\":\"5a6501063d9770c2\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"78724eb0528efffb\",\"/knowledge-medium/src/data/facetBridge.js\":\"9547a2598cc85237\",\"/knowledge-medium/src/data/facets.js\":\"654ef9cd59a8ecac\",\"/knowledge-medium/src/data/globalState.js\":\"6be198c1818107e9\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"aacb6ada4b89b77e\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"507345597eddbe28\",\"/knowledge-medium/src/data/internals/blockReads.js\":\"1edaf236e8fee6a4\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"d400b5cdf49dc38b\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"00915d27f509422f\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"7259e28c159dbf9a\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"a27f28b4302844b6\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"ec72f2d317bad131\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"c4859e6f2523d95b\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"6d679d651bf85bc1\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"00dd25891c72545a\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"4513b7f13604a50a\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"9532e6a26b49932d\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"8dc1c4ae34d39966\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"ea04b3ab60a0a002\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"401fbb75b68d2108\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"adff65775ed4ed0c\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"367512af0a09266b\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"9e8938e990abb1bc\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"d17111f7eac8cfea\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"500272e9dec1851c\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"f76bd5ed878cb8c5\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"2dce0f4c5be93ad9\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"0c02b61c2f8f4862\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"fd3c6ab8053837b6\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"4ae443e28fc17a9c\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"17894622b7aff9df\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"7f5a614da4ed1da9\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"1db70485141288b2\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"68f46bca12557900\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"fb2a5636b4a48c8d\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"376649f5b354144a\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"b8f2b1891fa8abc6\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"94d3b52002ce8fe9\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"f56da58a42171ed8\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"6699bb2cb0d35a05\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"efe0a9b0a8844440\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"76d937a6debf33cc\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"c02a958f9f1e30a4\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"bb06c6168c620096\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"0d2998bd9d1073ff\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"96ea74d49eb44f05\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"605f22641aefb884\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"369e67d52c685dbf\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"76c8b1c3f4cb020c\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"888ae01da969fb25\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"25b8c5f333b22b05\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"d302a51a03c9abfc\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"44dba1be11cb70cf\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"3a6648f4d8096d65\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"65b6e41443a48ded\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"a383541b9bd0ccbb\",\"/knowledge-medium/src/data/invalidation.js\":\"4e94776468920e6d\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"48e0480c092c5aab\",\"/knowledge-medium/src/data/kernelPage.js\":\"18167a0358406f02\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"e9d8906c0b82a173\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"f1f7f77232bdafe9\",\"/knowledge-medium/src/data/localDbStorage.js\":\"0d37de9ad81e16c7\",\"/knowledge-medium/src/data/localDbVfs.js\":\"822f5077fae7e4f9\",\"/knowledge-medium/src/data/localSchema.js\":\"495d9ddab64959b8\",\"/knowledge-medium/src/data/maintenance.js\":\"a817df56cd0ff97b\",\"/knowledge-medium/src/data/mergeProperties.js\":\"0fdab5c50a04fe45\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"8b50b0f8509b1894\",\"/knowledge-medium/src/data/migrationsPage.js\":\"4f9d263896cadcd5\",\"/knowledge-medium/src/data/mutators.js\":\"18d8125f2216b4ef\",\"/knowledge-medium/src/data/openEditorState.js\":\"acff18bfc5378181\",\"/knowledge-medium/src/data/orderKey.js\":\"a6f47c2fbda01f6b\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"1540279fe46ad087\",\"/knowledge-medium/src/data/outlineSurface.js\":\"dd14b129f970307f\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"1194cea3a157f5c8\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"c1aa8c71537c2b2c\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"19f8badf374eaa01\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"ad95611bfc0e8dbf\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"5aae67580aa448ee\",\"/knowledge-medium/src/data/properties.js\":\"e0a02783cc2f2f1c\",\"/knowledge-medium/src/data/propertiesPage.js\":\"d11aa9352ab3f2f7\",\"/knowledge-medium/src/data/propertyChildren.js\":\"097eb53ee07ab224\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"9adec11a00874b8c\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"4fe6afe3efae6b7a\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"1eeb09e1ee68e79d\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"0bfba62a8fbcb1cd\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"bfc3c5d971517fc5\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"1b8d6155edfadfa5\",\"/knowledge-medium/src/data/propertySeeds.js\":\"c35ac82e38620f38\",\"/knowledge-medium/src/data/recentsPage.js\":\"04fb391816739cdb\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"1d0c5518b238298d\",\"/knowledge-medium/src/data/referenceBlock.js\":\"971dcdb8226f2844\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"888cc3ef45b6cc88\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"0ed958a2c9f95447\",\"/knowledge-medium/src/data/repo.js\":\"d5f59c5f35c41082\",\"/knowledge-medium/src/data/repoProvider.js\":\"158d74831dfd2878\",\"/knowledge-medium/src/data/rowProperty.js\":\"556b0b5151328d85\",\"/knowledge-medium/src/data/searchFilter.js\":\"1addf2fc76734b17\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"612507c261977809\",\"/knowledge-medium/src/data/stateBlocks.js\":\"a8a4636fe9786774\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"51f73ac30619d727\",\"/knowledge-medium/src/data/structuralInsert.js\":\"2b2e9ce0de32f210\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"5fdf3769d04cb609\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"683e8fe5332e48e5\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"9c9aea57c6b34ebe\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"c8353dd1dee3af83\",\"/knowledge-medium/src/data/targets.js\":\"fe41b81e95e4fd9d\",\"/knowledge-medium/src/data/typeColors.js\":\"ec5b85e7726653fe\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"8e89271106442278\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"5dd3c615379e1895\",\"/knowledge-medium/src/data/typeExtraction.js\":\"a1281b2d227a19d5\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"bf9155faacc94204\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"af9bbd68ae4ed767\",\"/knowledge-medium/src/data/typeSeeds.js\":\"b9233b10657db657\",\"/knowledge-medium/src/data/typeTagger.js\":\"b2af39b5d4d521ab\",\"/knowledge-medium/src/data/typedRecords.js\":\"43531db2658db844\",\"/knowledge-medium/src/data/typesPage.js\":\"623a19abbcacac7a\",\"/knowledge-medium/src/data/userPrefs.js\":\"b874337c7a8348e9\",\"/knowledge-medium/src/data/userSchemasService.js\":\"d7be2c0f6a838b05\",\"/knowledge-medium/src/data/userTypesService.js\":\"77f0cc8dad99b9df\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"c5cd2cee955d2f9d\",\"/knowledge-medium/src/data/visibleChildren.js\":\"1f6f5da196d49cb3\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"02d1ca4b081dd71e\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"da874aab9bb58fa8\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"d288cbc19be60fbd\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"545fc95e84f9e5e5\",\"/knowledge-medium/src/data/workspaces.js\":\"232436eab04263d5\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"871715ee979a8b56\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"494a31de10e61dbb\",\"/knowledge-medium/src/editor/atTrigger.js\":\"97413ed80972821b\",\"/knowledge-medium/src/editor/autocomplete.js\":\"12b3a10a2967cbf4\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"60949e6f044271fe\",\"/knowledge-medium/src/editor/contentFlush.js\":\"45e3f06368bce71c\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"a688785bc46c83a9\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"372945bf6065498c\",\"/knowledge-medium/src/editor/heldCompletionEnter.js\":\"7cdbb676a2c0908a\",\"/knowledge-medium/src/editor/insertImage.js\":\"2da14f2c40fbe487\",\"/knowledge-medium/src/editor/openReference.js\":\"135dbb6437691c79\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"95cfc6792c00205b\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"bf5e32506418b3e8\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"77e5bfb06485fa0e\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"b60a1f7545481676\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"09dee88a65b097fa\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"07f6b719dd0a435b\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"b2b0fd7341a6737f\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"5176eba3ebd5146f\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"8379413d6e92560d\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"6525f788f30f83f8\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"03d02652c049274a\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"6516a2ace417b5df\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"f911430cb1462a95\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"ea88537e6cd95b1a\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"56ee1949452641e2\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"4ed7b3a2ff66cdea\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"f3d34a4d1b150b10\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"2b22c56e31f603e4\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"293520531853f88b\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"bbcaadc27db0ff27\",\"/knowledge-medium/src/extensions/core.js\":\"b63b129a85600214\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"762ed41aa242634b\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"1c0644cb303369ce\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"84356e69ee1be04a\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"915de1ad059cff05\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"db204f3e809d5075\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"595de43a847349ee\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"b53f0ed92ae30ccf\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"0de3401f97da1b8d\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"4889f861a764113f\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"a3da513cd016d02e\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"a3358071bb77c809\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"d4a11c1ced8fae87\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"606a2f50f8d3ea92\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"3e419f30e5a68258\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"4c3dac529f148943\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"60ea6edeb478e4fa\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"98a539140e90cf23\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"d7dcb9e6bdf0cc33\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"db84447a717e6efe\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"120bc193bacd63b4\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"5e0cd4bb19ad8805\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"8d1a9b81334b77fc\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"cff644295d85b231\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"48ffd31f55681d6e\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"54d59ae4aea59024\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"62899722963539ce\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"f4446c019fb21761\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"49b6eaba02886dfd\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"de54f505723f605f\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"b172cd0d40d1d4a8\",\"/knowledge-medium/src/facets/facet.js\":\"00b93fdabea353af\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"cf7df492d4bac9b1\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"5b2e1ef5b22f24fb\",\"/knowledge-medium/src/facets/togglable.js\":\"3032b5d6db535b44\",\"/knowledge-medium/src/facets/variantFacet.js\":\"84abbf8e764cbb20\",\"/knowledge-medium/src/facets/verbFacet.js\":\"37a346794d27c800\",\"/knowledge-medium/src/hooks/block.js\":\"5325d8ed3ac5f4b4\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"2f5268e17329afcf\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"f7871532a0106df8\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"8a77d8450e0df050\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"11c1ed6ccc74a00e\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"ca6f1f8ec4629944\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"c3c12c78f28906ef\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"f332d35de735fdf1\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"bc052f38709da1ab\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"2fdf62e60493526f\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"e9cc8cc30377461e\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"e094a7c903f4e9ae\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"1313394085b390b5\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"2970a855359dc77c\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"9fdaed6152206d6c\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"e30aef7af6bcc6a6\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"1ef386cfe90be614\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"99f0988369dbeb5d\",\"/knowledge-medium/src/lib/utils.js\":\"9c79ad57f9cb5aac\",\"/knowledge-medium/src/main.js\":\"3fdaed6ffe914a75\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"11152a7d3bf2fc72\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"605efc0662a3e488\",\"/knowledge-medium/src/markdown/context.js\":\"b3d775d262ffb30e\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"1bc5ade975b57ed6\",\"/knowledge-medium/src/markdown/extensions.js\":\"5e54db8a6fb785b9\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"a77268a45fc5129e\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"28f02e4e156731b8\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"fd3c30d7d547a277\",\"/knowledge-medium/src/minimal-editor.js\":\"017934553a13d887\",\"/knowledge-medium/src/paste/armedCut.js\":\"419d02028c03cad4\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"4865f09b1132d572\",\"/knowledge-medium/src/paste/clipboard.js\":\"22541b8af291b9e2\",\"/knowledge-medium/src/paste/decision.js\":\"a3e3767a503301eb\",\"/knowledge-medium/src/paste/operations.js\":\"cfe6e0303e1b3576\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"9d32795f57d92e98\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"692e1d0c659b6d74\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"0d50711a96993987\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"df37d06a69916fe2\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"ee3d69e6b94812b8\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"643e880c197018ce\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"2fa3c7da645fd02e\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"1756e28dece18921\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"55864758d5e247cf\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"43215e3c161a4821\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"ef37c03d0ecff558\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"e0ab88630c7f7a6a\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"79cecb6601f8b3f7\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b4fc0d673fbf0192\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"94f3a46853a33175\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"9caaab60df3ba7ac\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"561621daf1ed889a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"18af7e8d1245407b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"bf83063b1fe99f2e\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"85b5c15b070a2cf1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"6e8f6bc86732d15b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"76683e06b0b699aa\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"9b9fc917a3b16e2a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"dc479981b35292a8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"b393f3616b8f7aeb\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"d7a4de78e9a4a392\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"07c820bbbac29935\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"351a74cae9cd0995\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"540b00d3fdc72f8a\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"5c2364ef376222a1\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"092ca712c4dd06c1\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"153ed710f1d26d49\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"d46bf630c447ad68\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"41744237c0cf3c41\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"f6e0b3c17fbf27d6\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"7038fa06161efc43\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"6e483ffa4cd38c8b\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"20f5f762b64eb9d8\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"93d4aaaed09ff043\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"16d52ff66884fe8a\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"a98d404a67eb079c\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"e300510698804b71\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"b5a72af28ad7e0c8\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"f17781fc3019df5f\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"25b40b84847d62db\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"e0c6090650db25b5\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"35b01dfcd7cba089\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"ed7cf6925e99affd\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"31384bd0bb9dc239\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"dc67b28760a03586\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"bb0049e35d4cffa9\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"550ee04addbdbea8\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"70e93c1afd289022\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"ebf2f453e1569674\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"9d7ebf855e2dcaa9\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"ebba72677e0777a5\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"1cb4582b8141e360\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"c8350018effd207c\",\"/knowledge-medium/src/plugins/alias/index.js\":\"4f0f09faf031b763\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"542437cd44de23e5\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"ca3790b7747c1c33\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"3778b8a552168c4a\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"9f0223e26404cff6\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"04b1c929062f64a2\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"14802cacc8a2be8f\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"d929a110f6689471\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"c4b20f34695fe603\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"232f97e90bbf813b\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"4cc6110736d6ffb1\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"c8153c27f92181d8\",\"/knowledge-medium/src/plugins/annotations/commentSourceBatch.js\":\"514682f12b0ac93d\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"0ccf31c519b45703\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"d46fa43ce823d38e\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"1b0d874276178d80\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"240456d74b464f7a\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"44ed5f9d1c4c2a97\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"019ec494ed44e2fa\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"33631e568ad73cf2\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"e1be7d33be0c9579\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"fadcf4d55ebabfce\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"4077b66a35697bbb\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"1daa9fe4a24246f2\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"fc2984b667a8e376\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"07321644d0923b7a\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"21e5a0164751bd0a\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"a7566dad59704517\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"34f3b541df9f89fb\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"8b83803e0255e6b3\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"cc34639174de81b0\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"9136457c43b41a05\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"b1e8cee65e355231\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"2bbb520e886314de\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"a45c4af82dc7442f\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"734792adacb4d418\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"20c2460d101a5db7\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"12a37e1cba6a402a\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"bdd95e6d50d769e3\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"605e291a5db43f09\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"8d57cf444d50307c\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"f8cee478e786fac7\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"bc54a270445b9f3e\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"3ad24233e29be0ad\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"61c605ffdff8b89e\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"905904c4938dd66e\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"ece8d8bb87a50993\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"acb7e27134e48dc5\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"eca54cd2d9034b42\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"23fe3a28a97b611b\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"14463800e02bd86b\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"f91e6a75ab9e4571\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"f5c3c353b86b6e39\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"6d63c5046cdbad92\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"32214217c7e7d402\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"b6d9f223a6590e9e\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"fc11dce55291d9a3\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"248cc86cd671cb00\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"4f6ac5d0754fe786\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"c67def400e3aa107\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"9785ee0cf4924fe6\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"4b25d048be84187d\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"0d397d85505954db\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"dd1ab45d68834988\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"beb796e0a4ba7640\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"6e762c3ea45fca76\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"3e7d3619a91482c5\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"f74fa16508267244\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"1a53514d08b80e8a\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"1fbaec33ff246bf0\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"6c8bc9a8abc4988c\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"cb6884fd37e085b7\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"615193cda64adc21\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"6749e60103751d66\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"a71c71bbab9762b2\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"51311baf53167885\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"b3bb45cdf5f85131\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"6e3a3e29539f09d9\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"1608c44c1b593f51\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"5e4fc2aa602d3f48\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"56a22fa286690de1\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"f668195b56ed423b\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"e8df9218827e3ac7\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"b37376c1694cf2f4\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"48ed2a9afba7031b\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"77af4d04d278ebeb\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"ac3d17bf359c23f3\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"bb5384eee7ceff9d\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"a37fd7857fd2a486\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"2d35b47d0cfa304f\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"24f3ef81aab259f5\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"6da17199d03e0d89\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"888ce58602967267\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"452e3e58b296bcf5\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"0b6b4a72ced37c7f\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"b189091927784699\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"1532a05c41917c4e\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"2e34a47a17ddbf26\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"802bc660f94d7ccb\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"04ed296539076d84\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"fdc9653bf69f04db\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"a4dc0f45facc5d8d\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"0626c20f7adad680\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"f6943786371ffbf5\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"c98756c3db243205\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"4606c6678146b967\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"06b13777a6bb5a92\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"fd5429e2c94be1c0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"f5a9229b85601c23\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"b3421617974366bd\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"8cba2041e3c06ec5\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"324d147dea27d7ae\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"9dbd73c987e0ee99\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"bba131fa4e7f5b44\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"143815a239c57d56\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"f393b2cca593fcfb\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"d89ebfa2875707b8\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"907c1b0eaf52dbc5\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"130ac44c773f568d\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"7be2c7642e8bacfe\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"57763ff1b8ae2972\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"24d2aa0162245e68\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"4e528324e75c3a5c\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"28273e8229628f96\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"06e6eab2b0b328d9\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"4336ca75df6a5c04\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"d7f1149d48545495\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"2057f1e0f45bde6c\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"c2589fa1fa59edd6\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"f18f8e21d55f7fb5\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"ac66c67b8309bc4e\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"f5271bbc45e53470\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"34d560e0754b0fc5\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"c2d9204e14bd60e7\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"2b81ce62159a4dca\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"6a75d498a29d367f\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"5e50de00f6544f05\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"951ab0729c5952f8\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"a5bf5c8f3b36b731\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"9b62f9292f97271c\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"b0707b387787eec8\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"882b149ba33dc371\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"a026a9ae3fa00549\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"9a9f60224d3375d6\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"211b662924cb165f\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"2c3b013a7c987ab7\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"3f42c8aae5e8d4b3\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"c259757bc2f61c12\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"03e14175cd984876\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"4cf55407a5ded308\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"07557204f6500a48\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"78a809b6bdb02900\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"0f62a04e77d0d29d\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"c981b5a192e9ae10\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"4fd913db19bb1d8e\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"2907102af6928e03\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"a591311da6586b21\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"8d7d254510ca3c70\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"7a47c6e88e6ebf25\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"0d7cd68f8aa02310\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"8d8067bed5a8ae4f\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"379122855e4d5fb4\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"ef40f9bfe486940e\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"38a5471c2bdd9bc5\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"ce48316597b374a0\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"1e9e228df4d62de9\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"c875f370563d7a9f\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"0be34a8a3bfd6527\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"29fa6377aa5020da\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"f66eee42757d323d\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"daafd99ecf3a3d7a\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"c4276c6fb1fbecca\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"31d2c192ebab3638\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"212219a00ab131a3\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"219f6b515722dd25\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"8647ff7a3bd91047\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"23271e67f9f40ee4\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"554ebc67ca0ed11e\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"ef6e2bc0806c190d\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"ab8e3dd97fa7c4e0\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"2256a9dd3202d6b5\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"12bcef81899d085c\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"94aabae4c499ef7c\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"c7900a0ec341ab91\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"98e8c0808ba9e322\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"2da466b5389a9220\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"d969a95accdb2a33\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"7a0a89a0d486b8ba\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"40407b9390d8a4e8\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"48e3499d68af1e6b\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"6ae0f230d6dcbe49\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"2ae3eb2d5fda8467\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"78334ca1597fc101\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"2598d66cf23f974f\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"fd31bffdad1ebda5\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"e8f4fae66cc36556\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"4b0053a000b22eda\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"f388d6df0cc6d5ba\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"25b1a7a36fb640af\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"377fd7f28e7ad5c3\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"b3f8817028b6f1af\",\"/knowledge-medium/src/plugins/daily-notes/datedItems.js\":\"8dd471874b9d6b46\",\"/knowledge-medium/src/plugins/daily-notes/datedItemsQuery.js\":\"bfd20129bac6e06b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"0c6ee18d56ddb1a2\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"b323090824890db6\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"0d61de6999877306\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"6e3cb9a248bbe209\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"f1a5121072b9a1f3\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"7f5dc88fb9757e20\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"4ffa766ea4cfcbd8\",\"/knowledge-medium/src/plugins/daily-notes/prefs.js\":\"ce604b2403ce65a6\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"8b0e41ead14014d6\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"b3ea001ab745392b\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"048b79665cf11db3\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"83db4ba7ce70ca9a\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"316502fb48b86030\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"63cc4708d25b2f3d\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"1518f1641df7060b\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"9c8871cdfa2e4b7b\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"76244cb19af2756f\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"1413a3b64e7833a3\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"d2f8da3bb4b47a43\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"a615e327a75029e0\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"da80e08e14e05b30\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"9a432e213cfcce3e\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"f4b45dc7308188e8\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"4d2581fd9f267d7d\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"63568f12ad6f0c17\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"59a53eb823384993\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"5dc4d95f4cbd1295\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"015a22b88e405f87\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"c5dab71721b4dfea\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"3cc01ffa964cd317\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"a2bd6c5677fcbbee\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"96c416667cf558ef\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"cc36e296ba65d8e3\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"360cf5b60173d924\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"0a6a19ea5de9909d\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"0c27a65c1ea3d8bc\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"cf83ae573df5c45f\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"da023c8e80da26ba\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"2d87a551317a2644\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"4f49534bcf903652\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"5cd8811ae96e869a\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"47cd5e61dae2a017\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"7bf8ff1cacef32bb\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"f45f1a3b9414120e\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"543bf327e5f923f3\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"510d600f75172d72\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"6ee065832e1e3b2a\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"8f666454ae9124d0\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"2085d43f119820d7\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"6747fa3cbac64f22\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"bdde2e41b01bf400\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"c4884b9a3637fa76\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"7cbc571a3d134774\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"9dc366d517284ee2\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"b39e5580554c1aa8\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"ade09c0e44981612\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"645cf6cfb7dcfbc8\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"6e8b7a5ac0ccbcee\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"109507b470f0b5f2\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"e03d3f08c59accea\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"63801d7fa00841d3\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"60f8eb19f4033270\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"c903aaff1f631188\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"3f3ea6ed062043e9\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"556643a95e39e2ff\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"9388a6e37027ccb9\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"b880f81402d76aaf\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"65f1c0ff884c530d\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"9fcde8522bb1c587\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"06b959debb9b9394\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"bc1cba5ee5c1a9dc\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"a1ac2a0f79318b91\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"8e553fabc3643769\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"c14247a0f554f872\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"98180bdad11d20ed\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"cea4a797d019ad39\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"8b21d313eb9f09c0\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"3f1c3e3dda961bf2\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"987f7dc65fb0cd9c\",\"/knowledge-medium/src/plugins/geo/index.js\":\"2d9eca3bbed31eea\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"5eb5787312b460e9\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"b1eb2809b80d7db7\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"7449936f7d42f3c9\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"3b9ba4623c1dd8d0\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"53738f8d39f6ce4e\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"d9f4732127aed977\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"e060019ddc36e347\",\"/knowledge-medium/src/plugins/geo/query.js\":\"15d1c98d4636c27d\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"3125ccba9d9eeb15\",\"/knowledge-medium/src/plugins/grouped-backlinks/BacklinkGroup.js\":\"871a38c19e12eee2\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderAction.js\":\"d3b06485ea0f2b5f\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"3e4f94b59b105f10\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"d0945e9ddbc65a52\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"f8a68cd437d5f147\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"deda7c3e704456a5\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"ed2089a4176e1264\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"9f1bc8b078b904c1\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"3284913e61c81935\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"cc1e079c2c7a9aad\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"1d83e266018b5760\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"c53518d77805957b\",\"/knowledge-medium/src/plugins/grouped-backlinks/stickyGroups.js\":\"912a7e99f014af8a\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"b2e8507a68d11128\",\"/knowledge-medium/src/plugins/grouped-backlinks/useStickyGroupedResult.js\":\"c276d328c3d350e5\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"d1d44f6428109484\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"8cca70d4326bffb2\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"3a9a9a991f46824c\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"d43bbb1365504217\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"8857678db712d598\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"44cfc4b649b08c92\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"39950d259e96a099\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"425021908aafe089\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"7e50d2116d581bbe\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"92f07d423c6eaf6d\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"3e61920074624bc6\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"c9a76d4af50128fb\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"8c5dc08accba3d2b\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"b643371e91286d9b\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"6bce5d178cab0c9e\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"8061560f50572289\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"cdbae207f682ae52\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"f370ee1edf23c73f\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"f0748d9eec5edb69\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"79a884311eae14b0\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"1c8d4362ca62ac0c\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"48799e8150ec8991\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"19e2e05c9939c285\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"1ee52c064f96976b\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"d086853ad8aca756\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"f6149aa01a1627fe\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"08ce764b71ac59c3\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"d142f97761e5d6dd\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"d351ec76da56d8e8\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"04f1d2e83605dff5\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"61e509d8a7866369\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"6a785e5cca91aae2\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"aad6d4dab2fe5cba\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"f191a7fb072e5ef7\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"ae1a964ad7cb43f2\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"b19c573304f8bec1\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"4f02d41509795e1b\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"980eadc48ffa6df8\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"437da99a90ca8c3c\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"276a6f0d273a01ae\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"92a24c4269fa057f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"0b75e31f4f9aac06\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"0d8e9b3a92c075c3\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"6a9eba7556d9d577\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"66e516fcd5b75700\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"7cb0394515b8b7bd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"48e6aacc015d8229\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"4e46c40ebbca93fc\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"81421102cc3c33d6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"be4f33a0bc38cff8\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"dd9184b51ead8cee\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"38a002bdd7f94f39\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"931a5b3059cb8eda\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"dd52738ee086afbf\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"6200eeec88b3d899\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"df6b641a76c5b831\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"cf3a828e32cdcf41\",\"/knowledge-medium/src/plugins/onboarding/LessonProgress.js\":\"ee759eacd52223e5\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"732b979a0362e4d4\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"df58a24bd3ae7614\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"1fa41f71c10617d4\",\"/knowledge-medium/src/plugins/onboarding/dataExtension.js\":\"9ab3475b3b56d83d\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"180cd0f0923f83e6\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"e93069f5216457c6\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"f1b321d7e1d41c6a\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"6fdc1d3e8062b995\",\"/knowledge-medium/src/plugins/onboarding/lessons.js\":\"d9eb03079e537db0\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"f94e639c199ece67\",\"/knowledge-medium/src/plugins/onboarding/schema.js\":\"f6da73f270225bc3\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"79d95e2ff5eff74f\",\"/knowledge-medium/src/plugins/overdue-view/OverdueView.js\":\"718595153c45c865\",\"/knowledge-medium/src/plugins/overdue-view/SinceField.js\":\"287987cbbfde3e03\",\"/knowledge-medium/src/plugins/overdue-view/dataExtension.js\":\"8d0d4435ddf01838\",\"/knowledge-medium/src/plugins/overdue-view/facet.js\":\"4a9ce2b080bad9de\",\"/knowledge-medium/src/plugins/overdue-view/index.js\":\"6e2f89891ca87581\",\"/knowledge-medium/src/plugins/overdue-view/query.js\":\"7252a42aff5271e7\",\"/knowledge-medium/src/plugins/overdue-view/schema.js\":\"cd86f1f4e5e21a7d\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"97485e307f250e2a\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"10143b768ece64cf\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"a833bcfefebb587e\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"edc37a961baac6d6\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"dba85ebe1057de53\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"18a6688f9c614b15\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"bd55822d882a0086\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"44bc7f28c869235d\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"1023afb690c3f060\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"67c5d00610c45674\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"b6153d0dd505e5a8\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"56fc15ccd60f2af8\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"c21979c67c8cdc4f\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"e45bf26d2a05e08a\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"952197d271debec4\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"5aec4d96926e086c\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"d2be8360f56cccbc\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"486e6507a6b2078d\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"bfe6c719652aa784\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"0138733bf6a5e844\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"9062c7ac3a970450\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"3ec5aeae18199349\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"2559d02f9f286858\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"15f39b5781beb6db\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"2c6919a05b16e8e0\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"ea33053ece2d2cee\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"073af18f9718db57\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"5775c388561d9c07\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"b1758437100d930b\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"aa677a4541204126\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"8d584e2fd956de53\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"0ac24bdb812b20f8\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"0edf94b5769f3135\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"d37a7ef291999aaa\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"9ef43bc9aead066a\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"51843db1367bc9b8\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"e4600f11edfe2b1a\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"0d8d55c388bda319\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"461fd61693e26356\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"f375352c4cb6e3d0\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"50393d8c02f55cc9\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"3c83c1f1c8da6c67\",\"/knowledge-medium/src/plugins/recents/index.js\":\"0a58128a8eca15d2\",\"/knowledge-medium/src/plugins/recents/target.js\":\"2a6dac33733b3edd\",\"/knowledge-medium/src/plugins/recurring-events/RuleEditor.js\":\"546a6b2988743688\",\"/knowledge-medium/src/plugins/recurring-events/dataExtension.js\":\"bd17682df3943a18\",\"/knowledge-medium/src/plugins/recurring-events/index.js\":\"7eda1ce3a14c9671\",\"/knowledge-medium/src/plugins/recurring-events/reconcile.js\":\"2abb8a79e514ea1c\",\"/knowledge-medium/src/plugins/recurring-events/rule.js\":\"f2a830e427c4ac32\",\"/knowledge-medium/src/plugins/recurring-events/schedule.js\":\"eedbf7faeea4edb7\",\"/knowledge-medium/src/plugins/recurring-events/schema.js\":\"fbba31336349eda1\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"ab6a690817a72f81\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"7d8f66f9d7330c83\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"b81f7347149e491c\",\"/knowledge-medium/src/plugins/references/index.js\":\"316260bd936851e8\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"e2c5850274798423\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"5c811240c97a4a26\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"605513a86bef4160\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"f66cf1f2301af9ce\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"af55ea50432cbb78\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"7b4ca4bae2280d2a\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"5d6534885ab85c3b\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"1793c6fb4d59f437\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"8e3ac0b99ab11ebe\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"39dd6a9e084771b2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"c0c4a76634a62d0e\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"271268bad36f2c3b\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"9fa11fd169f8bd59\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"578e7e118965a705\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"338ee232a3cbfd6a\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"e5a9a1b91721920f\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"59b38b078f10c142\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"dac04960874de08e\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"58a1a6b78cc09b41\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"581a8d5e9593e9c0\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"f362c23c55ff712d\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"17f3d4187fa1f035\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"1c504f3a344f63b1\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"744da04e68e8e6c8\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"109437de7d213f3a\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"345c83e1d0d4c308\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"acbd1d8b80eb13aa\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"38300fbfe609bdb8\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"7896dd31f2e8275c\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"84c12b020e553e34\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"2ff7689a4f385b43\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"a513df96312eeaed\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"fab6821552496a9e\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"84a7584dd9208e3f\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"9bde9801f154c9c9\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"bd093740cdf1d1e4\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"270bbc4a50309c94\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"bfb4f6f1777a5762\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"349960c40a6fa2a7\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ebbe4ad1600429b8\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"7a9f786a5c7f9cfe\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"4fc2fdc3d361acb5\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"2b448baadbb151b3\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"68747b98ad50113b\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"f8207d8dd22acf78\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"8b7ee7be54a3145d\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"0755abe3911afe0f\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"b8934222534b5b88\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"29813156cfdaac10\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"2421e3578f97a318\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"d8f3df03ed494158\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"3f04657c8f41639e\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"b07d3bee042c19db\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"09f6dfa420c546d1\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"888683ebe1ff8602\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"0827d634cb6a5c7b\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"712eccabd3cd660f\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"501419a324c073a2\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"063cb83dfb1786c7\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"ef0ba789411503cf\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"b4c2fb72bc12166e\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"6f9c31351813b27e\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"c7417e782b2e95df\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"84e2eab8e6f28a34\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"11a95afe6ee1e822\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"f37f8869fdd05166\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"cfb93b6b2d51104b\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"06e52326635326e1\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"b4383502e416f8e3\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"acee0647aadbe952\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"28326d3dcce2d3dc\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"59ba5ad4128bd947\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"ef16f25ad5e72d4e\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"ddb8e2a57bf5597e\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"7d6ff9f09032d2b8\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"b12186ceb7e863ce\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"51719e37385added\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"b5dd2c11333868fe\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"fad453ec4d55368a\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"a354f85167df29d4\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"d4b0fb59be51f91f\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"64066716646cc148\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"8f22fdfee9e2fa19\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"d7034f3e603a48f3\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"62f0b20f68ec180d\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"34afee16864aa47d\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"a402cb5de39e5320\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"fd44a871a69bf49c\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"2f802ffa534a1e27\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"fd52394f04ba7e74\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"664ae9c674274039\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"805af191adf0a309\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"8825d0d4a87f8350\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"a2db747cf341923e\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"d4785b215eac3794\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"3fb155c21d16ad06\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"511a563296cddcd8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"8bb79181c0cfc80d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"d9fc843786f3eae8\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"d59f8b6c7dd054c2\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"3d1bd1aa717ae986\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"34020f25c947b1dc\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"43bf8a900272f3f2\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"a1ae17b68ae72d26\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"d326b1c6f3b6f18a\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"a3c36affccc3e821\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"dfd2edbe709e7afe\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"a5026618dcae72ce\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"efb6bedea230aed3\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a81b29daf333cc63\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"36e21eb4a348ffcf\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"e8761b61b9a97eb5\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"d0782d097f300022\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"765a42c7ec18ba62\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"bf18abf5906095cd\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"9b9ad8d909b5f019\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"1635a6fc121fa930\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"7c2c87be85bfacae\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"71fedef00575a5c7\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"ff51b7ac99d3b97d\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"6d1d4fc9e8e3aa52\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"53360659a239bf0d\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"6c2f5533befe46c4\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"dadc1c49413f9c40\",\"/knowledge-medium/src/plugins/tables/index.js\":\"fa8ac61e650c8df3\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"97dea6f7060756b9\",\"/knowledge-medium/src/plugins/tables/model.js\":\"804007f0b28580a0\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"d41d1d4700a31b1e\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"5ba489e613f176da\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"0216bf46967786b1\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"8d9bf94175174ec2\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"4cd730a06fc89dca\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"3a7ad0972f39f8b5\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"6e1c17c2c18e2e24\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"bf54ef05ecf7c3ea\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"b8f83fc853939caa\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"e006add8d1f00282\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"1c019f2514d6870a\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"7eec6ec5fa4c07cc\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"3e13522ad4e5b6dc\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"503a944295f9d20d\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"8f41d03eeb87037f\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"48fd7b63202f5264\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"674b2c2733a85d76\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"0a13e802994c8ff8\",\"/knowledge-medium/src/plugins/todo/index.js\":\"68552eba05056063\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"9a34687fc01c99bc\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"866f66490495b7c1\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"5765451de9efce0b\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"bbdc33855fec7514\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"0e6e029ee477d2c2\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"4a26237058fd0c20\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"30325e8148d77c07\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"f1c7f49941c29c04\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"0d4f209f79421d65\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"0d07024ad98cc0ab\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"d0336a572bc23a5b\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"561feb5ce355f427\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"abd089d4badf22ac\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"07d6f7cfa1617c16\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"ff48bd09f6b911e1\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"ed82e74c557f2375\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"3ff52b3b6d0e1849\",\"/knowledge-medium/src/plugins/video-player/playableUrl.js\":\"22e700111c9b16e5\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"ab4c07af85c2c1a7\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"413dc95ef76bdeae\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"ad6ae4cf6e08470d\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"4b663026d2026501\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"ab388e523eeebfe1\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"c77d182a8f61a442\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"1bde3f3cf5716928\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"636be0252f522ffd\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"1cc2a318abdc04f6\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"dc16590cecbb625b\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"30eb79bd7b7eabce\",\"/knowledge-medium/src/registerServiceWorker.js\":\"b550048b308a86dd\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"fc6805a1bc494aaf\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"9279305298b03d69\",\"/knowledge-medium/src/services/authStorage.js\":\"1c1d1dd67894fce8\",\"/knowledge-medium/src/services/powersync.js\":\"a3855e515ce1a2f7\",\"/knowledge-medium/src/services/supabase.js\":\"6459372df17ad8cd\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"f46a98bd11484120\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"f9595357288b76d0\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"2a08e73580fca09e\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"adb01cdd2f5cd7be\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"a8c81b56306ce3d8\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"00f3daa2f63a6227\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"c0c36b693319161d\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"f8483498b703810c\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"2b1662eec10f6d10\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"c9e0646ba390a73b\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"a1b0dc15fd645a12\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"1d3a7986a862bd9c\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"23e02ac745d8500f\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"0815053f9ce03224\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"29e1f305b2c7f103\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"29853fb63c800307\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"c1b7f0f2044a4489\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"8217b8792bfb2dd2\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"b42c2d9b5ccb8bba\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"da2096fa553f0593\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"1283729cc1bad97b\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"e38565eeb9930c8e\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"6f6ff19fbf5cddfe\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"e7bd6121537e3d8b\",\"/knowledge-medium/src/shortcuts/types.js\":\"98d20d2a49778590\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"842d8a7e9ef198c2\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"a7e96753a28c6561\",\"/knowledge-medium/src/shortcuts/utils.js\":\"1523628774a3ef0c\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"42dbc90dd91299b8\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"0bb86b695fad1062\",\"/knowledge-medium/src/sync/byteTransform.js\":\"81e6c64e9c2b932b\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"0142ecb0e9716729\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"f57d52572fadc318\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"3eda8784c8f38ab9\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"44eca19927ef6bf1\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"9d9b8abb1741ee23\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"036c71f78889a994\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"950b778022cb9390\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"209be719d35b7c1a\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"b2b4b6731a685e7f\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"dbf46c09ba877878\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"2adbdcad3e743609\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"f5de4fdb7ce2991c\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"8a0641a9a2ba75c2\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"70b0930846c68861\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"7aeb1b5113f7fc35\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"c586fde66ac52d70\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"d04c707896551a73\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"fe3c1dad67ffc18f\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"70ba1b1f1459c303\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"7ccc1fca7fdd8233\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"2fb55ab29b17861e\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"a866daf7de1d502e\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"baee2350926114c2\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"6a36bd14a15ee852\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"9054b0c31c1b1cb3\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"d421bdf48128a977\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"df531f20ab537de2\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"e6e86ec8afe3eaea\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"1c5f5f69aaf42c82\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"af408cb882afd9cb\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"ffbf2460188dee3f\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"c24f179d1cb66f55\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"d448819f92c22c95\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"8a4db766481fb182\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"49b8602fa9cc8b56\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"d6044de7c9cb0b87\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"a59bd7af596c9b0d\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"cb6b8b41ee6d07ba\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"35824854ad1cc42c\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"e6791434120fa717\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"527c74d011d64fda\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"6966143f74f81dbc\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"e8042f95b4ef299a\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"31f4c9931048a883\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"3795761a6f514c3c\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"4fa82b8a49527411\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"184d6db4a37b43db\",\"/knowledge-medium/src/sync/transform.js\":\"e0d446748a307af6\",\"/knowledge-medium/src/themeBootDefaults.js\":\"24e7415b12415bf3\",\"/knowledge-medium/src/types.js\":\"0067f243c1ffee76\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"c526371b36c0e039\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"0e1b4d9eded9d5af\",\"/knowledge-medium/src/utils/array.js\":\"61134584023d505b\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"8ed4ffa2da31c611\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"764b6959902e2004\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"4580c6102ea0be3b\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"5d487baec9929c9a\",\"/knowledge-medium/src/utils/callbackSet.js\":\"dbf9d9d73cefce6e\",\"/knowledge-medium/src/utils/clientId.js\":\"6b013652b961180d\",\"/knowledge-medium/src/utils/codemirror.js\":\"5ef147be18092d75\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"6116d6ee3b1b9fc9\",\"/knowledge-medium/src/utils/copy.js\":\"1ad3dc78b83850d9\",\"/knowledge-medium/src/utils/crc32.js\":\"290cbc578e8228bb\",\"/knowledge-medium/src/utils/dailyPage.js\":\"fccf1d888c535198\",\"/knowledge-medium/src/utils/dbForensics.js\":\"ef5aa5f7b5db4211\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"60f26e84ef625456\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"beceb0d7f50b8bd3\",\"/knowledge-medium/src/utils/dialogs.js\":\"28a5119b69c1c78b\",\"/knowledge-medium/src/utils/dom.js\":\"b0ffe13a925ca7bf\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"1bd59049e7872afb\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"f82ab9bf32f48a0f\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"55d112fc8726aacc\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"fde48c1820708e0d\",\"/knowledge-medium/src/utils/flipSlide.js\":\"09f2f72788ba7a82\",\"/knowledge-medium/src/utils/fnv1a.js\":\"2c5979591558b602\",\"/knowledge-medium/src/utils/formatBytes.js\":\"4c0f8f33573d42d0\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"ca01c8a5d7312f68\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"777918f466407696\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"21f3a241f64cfa40\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"9cf2c2ff5cdb2714\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"dcfb4299882100b4\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"acb08e9a342fe23d\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"1b0b23fe20986d9e\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"59076d1de9b6ab6d\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"66b0a89c7d964165\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"ad3638dc6f32c1b9\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"042c9b01beba5e61\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"8899ab61c5aefe7c\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"4ded3bfc09332853\",\"/knowledge-medium/src/utils/markdownParser.js\":\"78638bd1bd2bd200\",\"/knowledge-medium/src/utils/memoize.js\":\"d624bb1b82a47696\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"c614623fd0c07b1c\",\"/knowledge-medium/src/utils/nameList.js\":\"e09414fb3232aac5\",\"/knowledge-medium/src/utils/navigation.js\":\"87663b55238df519\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"fb47ebbf7cd6e53f\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"7621beec93e12ecf\",\"/knowledge-medium/src/utils/panelClearance.js\":\"a1b578dc73777e07\",\"/knowledge-medium/src/utils/panelHistory.js\":\"44f931fbde2c7480\",\"/knowledge-medium/src/utils/panelLanes.js\":\"c4ad3866c11789eb\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"8a08e40fb281df7f\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"995adab6d6618e2a\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"92d33f1ecc0f5def\",\"/knowledge-medium/src/utils/platform.js\":\"42f9cafe999fefe3\",\"/knowledge-medium/src/utils/pluralize.js\":\"75f33892c35672c6\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"05d8ee262e5ce8d4\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"17e379949ae9992f\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"b7265b2c267ec5c1\",\"/knowledge-medium/src/utils/react.js\":\"5f809da111f9aed5\",\"/knowledge-medium/src/utils/reducedMotion.js\":\"7ed5ff7fe39cb2b8\",\"/knowledge-medium/src/utils/relativeDate.js\":\"c4598f718268408c\",\"/knowledge-medium/src/utils/relativeTime.js\":\"fd956ae77dc8f62a\",\"/knowledge-medium/src/utils/renderScope.js\":\"f954b5c8428c8625\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"2398724315cd94a1\",\"/knowledge-medium/src/utils/routing.js\":\"c71794f36fb37c58\",\"/knowledge-medium/src/utils/safeMode.js\":\"317ae20fb21824c2\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"b1a8b513a34d2d15\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"a0de93e9cef597df\",\"/knowledge-medium/src/utils/selection.js\":\"e207f45c7bf22f4f\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"33e529f526200839\",\"/knowledge-medium/src/utils/startFirstLine.js\":\"892c4daf8db416a7\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"ef6cdcd67b507eb7\",\"/knowledge-medium/src/utils/state.js\":\"fea091cf9e4799c7\",\"/knowledge-medium/src/utils/string.js\":\"1b8e9d2a534114f0\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"ad4c4a62f5529b53\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"f1d75d82565cdf4b\",\"/knowledge-medium/src/utils/toast.js\":\"5daf801f998aacc1\",\"/knowledge-medium/src/utils/toggleStore.js\":\"487abf1cc7632506\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"b5fb5264ca7003e1\",\"/knowledge-medium/src/utils/userActivity.js\":\"52d123eb85da4fcf\",\"/knowledge-medium/src/utils/viewTransition.js\":\"7aa0d830d0fbc394\",\"/knowledge-medium/src/utils/viewport.js\":\"127e73c592d9b23d\",\"/knowledge-medium/src/utils/webLock.js\":\"b133c2dbe9932689\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"37edba781fe9f69b\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"f1ffa1cd2d6ee6b4\",\"/knowledge-medium/src/utils/zipArchive.js\":\"e2c8d6fdb042fde5\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"099ff75fa2a619c7\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"37f779d4198be553\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"17fc074ac5da6d68\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"4dc01bcf316962d8\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"dae26b65bb1f4dc7\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"a0602722030c31e5\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"488d571941ba4867\",\"/knowledge-medium/src/vendor/react-dom.js\":\"745bed28b1145486\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"577dc9641df2340c\",\"/knowledge-medium/src/vendor/react.js\":\"51884bffc3d07f86\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

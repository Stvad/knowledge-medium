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
		buildId: "b78f3fe2698b-0ea6b9e5",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"5e781906981514fa\",\"/knowledge-medium/index.html\":\"5e781906981514fa\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-CWJZPi-E.js\":\"d66849bce2cbf660\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"2e96cd464a3ccdcb\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-Bbt_MS5u.js\":\"8e7a6a19b314e628\",\"/knowledge-medium/chunks/FacadeVFS-BRfpEkQ5.js\":\"45c6885772994055\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-7xcFaE-B.js\":\"d12b3f97434bea03\",\"/knowledge-medium/chunks/MemoryVFS-DNTiYC5S.js\":\"b13794b60c650031\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-DBWum_9y.js\":\"6dc80b799ef868c7\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-BzddMPyf.js\":\"926a45f84d4b175a\",\"/knowledge-medium/chunks/Preview-SnkrxSBs.js\":\"769ed0e2ba923467\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-MSjJU7a-.js\":\"aecbd4397f24fc23\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-C5TmMS4f.js\":\"dbfdd6129c5a9449\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-Dkdx-ZBl.js\":\"b8d974e3a53b7961\",\"/knowledge-medium/chunks/freezeExtensionImports-BzNtMPQs.js\":\"7e738b6e92c991ba\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-B68wX4i7.js\":\"5de955f0db4326dc\",\"/knowledge-medium/chunks/react-COxPc_Tq.js\":\"3023bc240b9a04ba\",\"/knowledge-medium/chunks/react-CgOQLyd_.js\":\"8853afe2d5f57aeb\",\"/knowledge-medium/chunks/react-DJHTGowd.js\":\"69b3afcdecf32e40\",\"/knowledge-medium/chunks/react-DvfLf6aK.js\":\"ab2fbde858c299bd\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-CrAJBwuQ.js\":\"85d6dd7454b4da0c\",\"/knowledge-medium/chunks/react-dom-server.browser.production-CLdMPq1_.js\":\"af07379c4fd16e5e\",\"/knowledge-medium/chunks/react-dom-server.edge.production-jWyg8H9W.js\":\"09391fc8e350f7fd\",\"/knowledge-medium/chunks/react-dzLZFndE.js\":\"af2ef270212f1083\",\"/knowledge-medium/chunks/react-r0oAs93Y.js\":\"0d6fa962bcdaa397\",\"/knowledge-medium/chunks/react-rSIppcKd.js\":\"6534c86c7c7d9c7b\",\"/knowledge-medium/chunks/server.browser-BAjgcrN_.js\":\"32957bc23b17d3e7\",\"/knowledge-medium/chunks/textarea-CDsSQbCF.js\":\"02420f0931f02eb2\",\"/knowledge-medium/chunks/ui-BOZFfwA_.js\":\"068a45e71854f9c1\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"1997a48358c2395e\",\"/knowledge-medium/src/appUpdate.js\":\"6e40e88033b08741\",\"/knowledge-medium/src/appVersion.js\":\"dd0fd48cc7065112\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"1a467344fff81b74\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"cbc932c2c40fc5d5\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"48d52119f06c1c4f\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"d24910900b53042b\",\"/knowledge-medium/src/components/BlockComponent.js\":\"e8f6a65ed48dd7cf\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"53a9fb15b00aac10\",\"/knowledge-medium/src/components/BlockEditor.js\":\"0e15b136f623a5a8\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"8f7c2ef9ff4cd8c4\",\"/knowledge-medium/src/components/BlockProperties.js\":\"88acef021dd766a7\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"f8a71fdd61df26a3\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"5b391c9be61acb46\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"50046222b2c78dc0\",\"/knowledge-medium/src/components/DividerHandle.js\":\"a45e6ac00eaa948d\",\"/knowledge-medium/src/components/DraftEditor.js\":\"04eaab506b033214\",\"/knowledge-medium/src/components/GutterPill.js\":\"7a8f4ad715f64c5c\",\"/knowledge-medium/src/components/Header.js\":\"fd6da08332238bfd\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"e845234f02779096\",\"/knowledge-medium/src/components/Login.js\":\"5a5a523ba4920653\",\"/knowledge-medium/src/components/SourceReview.js\":\"a17117392b6ede09\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"352d783cc0d4afae\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"c843b43b40c3da36\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"75be7af55ce9474c\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"cea15ea496d635ba\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"8874b0b850a95144\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"8f1061e4998c9833\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"fd2a52636f3f2447\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"0faa2437f9e1fd2f\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"6c304b9794cc4104\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"2351905f08f253de\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"9b7220c698eff42f\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"952fc9e06a7eb035\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"1696be24f2841f7b\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"a702af4819670463\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"d4d02507779d1b38\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"3c65cf3f9b96e7ad\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"af9ea8057e5b0e10\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"51797f07aff7b72a\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"bcf3ac5c4644738f\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"20710fd44eec563f\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"a2d1b7f9728ca94d\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"521a23705697dc67\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"08ee2e5ab4d3a4ac\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"fa690f459c41ef27\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"e0fce78bdb7b8c29\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"172f6e70efd02c17\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"f34266ad28776100\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"f0a46a9f7b431ad0\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"8d18197f5f33bf84\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"69f145cf2d9eae45\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"712a261b5afb1af8\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"171ca05592a1387e\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"194d6c1fefba2fef\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"66176600a1f64621\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"bd2c4c2c829b0b4f\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"04845b80d8c8e2b8\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"9cea4e76e6c3a3f2\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"03e0a2cb0c47b067\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"12df470637b6cf5d\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"12bc8ea1fc45cc5f\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"bc07a75f94f1d246\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"6b2e7ed16f97237a\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"ab9a53ac01e9f886\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"61611757ad44bd5b\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"be116ff30c841f91\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"4180ea8c78f9ab65\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"0345116a250d88c7\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"5ca5b144d5c8c80b\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"14fde0da390bc2a6\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"9ab04aa3a3966d8c\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"73515e12261111e2\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"020b46385b758cee\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"905f75c61537be1a\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"f9c38ad3b46a0bb0\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"183be0597c528b39\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"211ba4ea2daf0643\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"466ba3033077028a\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"3cc57b2fc143186d\",\"/knowledge-medium/src/components/ui/button.js\":\"f511a18270232437\",\"/knowledge-medium/src/components/ui/card.js\":\"1912a84a04cc6505\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"751801e5036f107c\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"e16a383bd1649a2b\",\"/knowledge-medium/src/components/ui/command.js\":\"220c57f12ef3f03e\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"284347236b0034f2\",\"/knowledge-medium/src/components/ui/dialog.js\":\"527b277df39c89b6\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"e02e8e0eeb8c8510\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"2c232b11660a7adf\",\"/knowledge-medium/src/components/ui/index.js\":\"c87c319272a3f179\",\"/knowledge-medium/src/components/ui/input.js\":\"a3290bc2c818355e\",\"/knowledge-medium/src/components/ui/kbd.js\":\"76d57ab6ee83c7b2\",\"/knowledge-medium/src/components/ui/label.js\":\"2ce6a4b1ff5bff95\",\"/knowledge-medium/src/components/ui/textarea.js\":\"00bce1d3a3fb82f2\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"cbee4eddbc230661\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"5c053c7d1c6b400f\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"dab6f60b2315e491\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"ec2f4f8b9fa96f65\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"d4513bc0df39e5e4\",\"/knowledge-medium/src/components/util/error.js\":\"7c0abf7394ef6a1d\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"7257b8c8551e77c6\",\"/knowledge-medium/src/components/util/suspense.js\":\"637b025527a45ca2\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"2485af873f191d26\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"de1ca55f93c0eb12\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"18ed595f5d812d3d\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"a3439a9c464890d3\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"f9807b3325a9ad47\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"eee07a712c95735a\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"17045f8e249c45a3\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"b67ecda43680ba9f\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"1ea338f3f17189f9\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"35952d91708de5dc\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ee5e016196e09de9\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"5adedff360b421e3\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"73a643f31038a19a\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"7f4a0fd0a8c4da76\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"3180e9f6835b3b57\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"1ccb91b858ccffd6\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"fc63a56fb238f49c\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"0e9d57e38a45061d\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"e19f216d1dceca17\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"f015ba8affd0d001\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"68cd620ea80a4ace\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"5551c52915cc36a8\",\"/knowledge-medium/src/context/block.js\":\"0dae88524627e4a6\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"7c40a179fd5626b3\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"33b82800c6070043\",\"/knowledge-medium/src/context/repo.js\":\"91e74d0f558ef228\",\"/knowledge-medium/src/data/aliasClaim.js\":\"1f7700946923759c\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"0844d83db7199971\",\"/knowledge-medium/src/data/api/blockData.js\":\"fef9269c2557eab5\",\"/knowledge-medium/src/data/api/blockType.js\":\"c1f8073772f44638\",\"/knowledge-medium/src/data/api/changeScope.js\":\"715e85d332601395\",\"/knowledge-medium/src/data/api/codecs.js\":\"254b439a3c9f9305\",\"/knowledge-medium/src/data/api/derivedData.js\":\"3107fe4ac7443a7c\",\"/knowledge-medium/src/data/api/errors.js\":\"cba65d3179b853be\",\"/knowledge-medium/src/data/api/events.js\":\"ebef036299f804f4\",\"/knowledge-medium/src/data/api/handle.js\":\"75baa382fbf2c63c\",\"/knowledge-medium/src/data/api/index.js\":\"958f5392d959e6fb\",\"/knowledge-medium/src/data/api/mutator.js\":\"2ed810cc8589a514\",\"/knowledge-medium/src/data/api/processor.js\":\"b8dde8b11ff198a1\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"db9e230fb66122c7\",\"/knowledge-medium/src/data/api/query.js\":\"684277c46774d354\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"7e854ff061fa5aa1\",\"/knowledge-medium/src/data/api/schema.js\":\"75baa382fbf2c63c\",\"/knowledge-medium/src/data/api/tx.js\":\"75baa382fbf2c63c\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"879c21e6875cc177\",\"/knowledge-medium/src/data/api/user.js\":\"96fbd1e0d206e0a9\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"595678e029dd7f4f\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"46630eaa250bd1e5\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"5793edb94bdfa66e\",\"/knowledge-medium/src/data/block.js\":\"1fc5a6b0b2a3d393\",\"/knowledge-medium/src/data/blockCache.js\":\"8d402dc7d283e39d\",\"/knowledge-medium/src/data/blockId.js\":\"7d6a3c33a7a189bb\",\"/knowledge-medium/src/data/blockLiveness.js\":\"b99ccd079eda37e2\",\"/knowledge-medium/src/data/blockMerge.js\":\"d14de776a771c7ac\",\"/knowledge-medium/src/data/blockSchema.js\":\"c7e3186e2a1d9de2\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"fa6f11a8d7d0f5d5\",\"/knowledge-medium/src/data/blockTypes.js\":\"df4f297dbe2e77c1\",\"/knowledge-medium/src/data/childrenView.js\":\"c065083d8d8977ae\",\"/knowledge-medium/src/data/clientContext.js\":\"12b3c0bcd2957696\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"3e9e3b4e9aefb44d\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"5ff95d045f23deb5\",\"/knowledge-medium/src/data/derivedIds.js\":\"9d5713516a315d88\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"827fd49b1a1f769b\",\"/knowledge-medium/src/data/facetBridge.js\":\"40fadc1953aa90cb\",\"/knowledge-medium/src/data/facets.js\":\"58e5bb3453546937\",\"/knowledge-medium/src/data/globalState.js\":\"8bdda2258284895e\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"bea330367a227e11\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"6fe10ca2b04b457e\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"a4076d206518daad\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"f80addd2ce19a607\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"d12ff48fd0dbd214\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"f1b406d4c360faa8\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"08b08bd0dcf63f0f\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"d70588c1b81b3894\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"55cc5a3f2b85968b\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"1037de1addc7c7e1\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"4f7b419cbcd6dd79\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"94bd47ab6f05a22a\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"4baca3e967ffdb93\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"2250880485b2bdfa\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"54a8f784516ed400\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"b98b59af0ec6a18b\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"27dd6f74537e7eda\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"bf7d710567805517\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"f093fc32f14f0521\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"8892be335c5cdce1\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"b7dd7a95a18f4bb6\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"e9cb27dcc9ac738e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"ac1f720526c033fe\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"02b7df36b604c7d3\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"44a6e796fc686898\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"05f7ad0b887bfe88\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"a321903380e45024\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"1502d89f8287bdc0\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"bb8bf8f6293bc65c\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"63157cb2f4dce93d\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"a2c8929be90fd500\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"a080160947df7441\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"49a29dc9cc182272\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"d663684fe5c96793\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"72a2a6515ab04c08\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"d99be59323e26b38\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"1631acce7d0d5432\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"5ec941519e672481\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"9718645fc1c5c244\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"5d1a6f182d8fd38b\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"b06569f88981cce6\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"af3c23f7345bf4b8\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"0da1a6d5ccc8372e\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"e16cbd254700e22e\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"bb2694094bab6809\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"cfffd3f89793934c\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"79aedea4808326e0\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"52396aeb8076e138\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"134ac546a25a9f26\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"4b3fea9319a522f6\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"0d155831f5852031\",\"/knowledge-medium/src/data/invalidation.js\":\"da3c9c5e1c0352b9\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"9c006a7239628b70\",\"/knowledge-medium/src/data/kernelPage.js\":\"0666124b3142476d\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"315b34511485a68f\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"b72f4e305db1e7c9\",\"/knowledge-medium/src/data/localDbStorage.js\":\"be5c72f0463ca442\",\"/knowledge-medium/src/data/localDbVfs.js\":\"6dd27aacba78cc19\",\"/knowledge-medium/src/data/localSchema.js\":\"ee554248acb4445d\",\"/knowledge-medium/src/data/maintenance.js\":\"ef3b4111f9b46265\",\"/knowledge-medium/src/data/mergeProperties.js\":\"35585f48a5ac39e1\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"061c24c37fdcc3aa\",\"/knowledge-medium/src/data/migrationsPage.js\":\"182f558077f020a9\",\"/knowledge-medium/src/data/mutators.js\":\"b1112d7489891f79\",\"/knowledge-medium/src/data/orderKey.js\":\"63aa2915253a6eb4\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"de2d2cdb078b6eda\",\"/knowledge-medium/src/data/outlineSurface.js\":\"c08ee186ed7a38f8\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"1f2383c38ec45b4a\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"a9dcb6d0da18d448\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"e2a3ad4045c6d544\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"e89e7d2608b29212\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"54c8b0831251bbf2\",\"/knowledge-medium/src/data/properties.js\":\"9ab3f54336417e24\",\"/knowledge-medium/src/data/propertiesPage.js\":\"fafe67975c67a8ea\",\"/knowledge-medium/src/data/propertyChildren.js\":\"dda2cf342ac36683\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"361fc350498e3bdf\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"7a8be53da93a5b15\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"4e3f356540a7655c\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"87eea9b25e973f06\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"ece2913950d34097\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"c766c2ae0fc5d330\",\"/knowledge-medium/src/data/propertySeeds.js\":\"26b8d05e4df443f1\",\"/knowledge-medium/src/data/recentsPage.js\":\"22e5c7fcd1122de8\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"51d5b119e4306bff\",\"/knowledge-medium/src/data/referenceBlock.js\":\"b09268d30489f7fc\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"ea4ab8f1790ccef4\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"d68b396f5a073655\",\"/knowledge-medium/src/data/repo.js\":\"fb8267c550430d8e\",\"/knowledge-medium/src/data/repoProvider.js\":\"a8d786ac916010d6\",\"/knowledge-medium/src/data/rowProperty.js\":\"009a776faa1b8efd\",\"/knowledge-medium/src/data/searchFilter.js\":\"6c09d5b3f65f4e7b\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"fe2d89b7ffa25f06\",\"/knowledge-medium/src/data/stateBlocks.js\":\"8080ac259f2057f2\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"90bab1393841219b\",\"/knowledge-medium/src/data/structuralInsert.js\":\"2378022ec15782af\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"b3c7108fd66b7a54\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"b3b3b99f52f845c5\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"736fcbe55c3c25d6\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"06519b7ad2e1d4d0\",\"/knowledge-medium/src/data/targets.js\":\"dfe341efbf428fad\",\"/knowledge-medium/src/data/typeColors.js\":\"12dc4daadc16236b\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"9d9e68d10e541c82\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"2c90648dcdc68e4a\",\"/knowledge-medium/src/data/typeExtraction.js\":\"a4f3d65e9e02568f\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"531350b7bfd6a9e5\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"b98f28ee621dfd39\",\"/knowledge-medium/src/data/typeSeeds.js\":\"784b8f19fde4dde2\",\"/knowledge-medium/src/data/typeTagger.js\":\"db51c3968a272b5c\",\"/knowledge-medium/src/data/typedRecords.js\":\"d04d4b08c46ea494\",\"/knowledge-medium/src/data/typesPage.js\":\"f266ceb5ed0c9585\",\"/knowledge-medium/src/data/userPrefs.js\":\"97d83bb0f07e0ca0\",\"/knowledge-medium/src/data/userSchemasService.js\":\"5f3182ae37d83fd8\",\"/knowledge-medium/src/data/userTypesService.js\":\"807c28959bb0f493\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"366e7e5a69e43b5d\",\"/knowledge-medium/src/data/visibleChildren.js\":\"8bbb21d0480c5fee\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"15d057a5cf8e66e4\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"3a15d6d90738a262\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"ddcba2dc92f91fcc\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"a68654a57f56ebee\",\"/knowledge-medium/src/data/workspaces.js\":\"c6ee76c71fcd2486\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"520d8affd9b1ba64\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"06a6f81bc4b40d6e\",\"/knowledge-medium/src/editor/atTrigger.js\":\"24a4b127f6f273f3\",\"/knowledge-medium/src/editor/autocomplete.js\":\"0d3411ed9073dad0\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"07859cc39e922e64\",\"/knowledge-medium/src/editor/contentFlush.js\":\"4ded7b64a52c579d\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"6f34e9aa67e70d4f\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"51da0a5ffc27f2ea\",\"/knowledge-medium/src/editor/insertImage.js\":\"98237fc692b94efa\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"ee563dbf22b3b91e\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"094c389ce3190783\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"84f4f1667da5e8d2\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"2b42deb4c7686689\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"c137552a31d24a2c\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"e3262cf607cc80a0\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"8184d22eebe31b4a\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"8801a3b9f4ca0690\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"af2f4ff5c5916291\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"258c8b759f650604\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"d08ad0f8aa288caa\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"6810068d686ae4d6\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"5816b6268535cdc8\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"95f1b3c77ee6a0cc\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"0baf685c8e03f0fe\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"e6e3efb0f210f747\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"5d1dfbaa6c50ff46\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"2781c88286e36b23\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"c26d0c507acd0883\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"1dca0d4f2dad42b9\",\"/knowledge-medium/src/extensions/core.js\":\"f41741fa123f6534\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"2dc4b5678e03649e\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"c5b026b5609f1b5e\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"9617eee30faa770c\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"d0c14f4479078253\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"d1229166ee38e736\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"b881080f770feb80\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"57f9af042d87cfc2\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"a1e84ec3b9e7773b\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"678e915fbbb765d6\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"6419942091988ca0\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"463bc82227cbc0ea\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"0e1e8eb35f8f3d3d\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"eef45d42a4922d47\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"416b2582503bd3e6\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"07e1ad1d552a5af3\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"9bb95c96b4886cd5\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"24eac601afe4927c\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"9e4a3b4e5ba20d6b\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"1bdaa55c63834a6c\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"d9a34f5ba00df299\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"5508c368a4063cc5\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"ffb157fd9f75abc6\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"98dba060bd1f310b\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"f38681a6f0312a9c\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"6ad0aeaf7c3335e4\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"2fbbcf5686e0bea3\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"715f005ae0b62bf1\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"c96fb9f332f65938\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"05bd6c20e5576d6c\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"a4b8f5f4aa12fe3a\",\"/knowledge-medium/src/facets/facet.js\":\"2f9fab05c9df656a\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"ffd7ed4efb12227d\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"d3c3060eb6155d93\",\"/knowledge-medium/src/facets/togglable.js\":\"796b2559a47ecded\",\"/knowledge-medium/src/facets/variantFacet.js\":\"1350a64af3048102\",\"/knowledge-medium/src/facets/verbFacet.js\":\"9c3cacff24007ca9\",\"/knowledge-medium/src/hooks/block.js\":\"76b061310ba931b1\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"1690d4556a21f378\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"4af0690e840a290d\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"45ef96e668022714\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"e2069d8b23601016\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"aced2f3ec2bb230f\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"1c651e2c7b55c5b3\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"4d331eaa9f41bcb2\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"c0741e231db502b9\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"3c105e5de9da6c12\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"1fe0e72b08bcb398\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"30060448a6f926bc\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"82976e69a2867c77\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"8c7dcac16bd1d3f4\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"b3fbe4616bba6dc8\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"3858e8da7aca65a1\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"dd53547b318a1ab6\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"3a13fbd46489cbbd\",\"/knowledge-medium/src/lib/utils.js\":\"da638c9f1c22969d\",\"/knowledge-medium/src/main.js\":\"9f17dd677ec7ab73\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"e17e9130b1964ae9\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"a46916c0d1cc330e\",\"/knowledge-medium/src/markdown/context.js\":\"5a4d0d5cf95e6ee8\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"bef7a727e2ded247\",\"/knowledge-medium/src/markdown/extensions.js\":\"6ca72be5d056776a\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"f1864991e3cdd836\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"a1604705fd391a2f\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"f04ddf37f4a09e6f\",\"/knowledge-medium/src/minimal-editor.js\":\"e7772d1d637d4c07\",\"/knowledge-medium/src/paste/armedCut.js\":\"ba3db42eceea8a4b\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"31e84703b2c04626\",\"/knowledge-medium/src/paste/clipboard.js\":\"4d376d0952fc11f0\",\"/knowledge-medium/src/paste/decision.js\":\"15801ac2bb0167a6\",\"/knowledge-medium/src/paste/operations.js\":\"8dbf6fc43e517eeb\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"bcd982d5654fa74a\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"44af2078f9251214\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"e66eac2e47a5d216\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"40f862de8a6ccfcf\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"df1c0ce660e490b3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"f6fd98421ca86289\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"c5650777b456eecb\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"70b596b7efc89184\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"a215503a4895b45b\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"fa13256b393be590\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"6ee996b376c805d3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"5ce69a2a849353ce\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"f3b31a51da1b38b3\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"5a341fe405da5407\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"12e0e729e2a695fd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"809101d2f4f7019a\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"a8b2ec5c2d435434\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"c7e8db5de25878d9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"61fcd6138b77a36d\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"e1719da2ca18131f\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"1d044607de2e4058\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"193196423a1350ce\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"ec1b5e272117fc94\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"c5fae76a13aba614\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"8425fadbe96dffe8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"b6edf076ebf2a24b\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e7b214689292f609\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"78aac341041ea123\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"9c672930b783b190\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"7585c6108780a198\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"d3178759c1d19b3e\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"fe4d02a8323fa40c\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"db66b9ff8be93a77\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"5250a5ca94ddcb9c\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"e15b47acf3e4f451\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"88133d9c6cb2fc50\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"d43d941d7a20a3d3\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"7ff7799e8647857f\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"f70a8bb60af0253f\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"e209694f0e604f62\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"4b73d4cf553eda38\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"c3682023d10eb6f1\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"77faa3e814122675\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"5ea6b832006a4786\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"cfd61372e1457471\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a077aa383f889a65\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"3fbd3f42db15a911\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"f1c647583e23eb11\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"b68a833e35a49bf9\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"5768da03e6cec01f\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"229eb355517bdc15\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"44e2eaec692034ca\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"6e4b0061f71133c0\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"24d8e53827109b92\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"6c17db34a6d478fd\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"24571017ea654ce6\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"e0bd8c25f56a1856\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"3d2e9e12032d8110\",\"/knowledge-medium/src/plugins/alias/index.js\":\"7bf40ac6cb51b866\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"49dcfb6b98a077f0\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"8f3ff2849314cf03\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"0f65c4c4ffca3e50\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"d89d903612de8605\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"c9de5982dff69571\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"88d8ec7d9214b798\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"1353662dae9aec2e\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"879488f4dfd36c3d\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"1771dde0a4378d3a\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"27f44850d50a9020\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"e929232e7125f480\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"857dad8bf3f3e0d9\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"6aca8941ef08753d\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"376226d53cedc7bd\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"c90ef2a49c76d5ec\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"f3b9037dba56d619\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"e64390afa2759523\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"af8797ccdec1c93e\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"e1fd58a1801a175e\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"e04e701273320526\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"4cfe4e60316bbda1\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"723d972108f80f95\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"80ca61ffc4865207\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"8cb2cf3fd8afdae5\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"0e52b99beb54b5e6\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"cb4a2b4099b5cf54\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"326dc8e8bab7fea2\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"a36cbd41183766aa\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"57092f8123027d43\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"6307e4eb0c60bf8d\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"a71250e6e1bf7e08\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"65f8ea5f2071dc3c\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"bc1f3c9d3c1ef76f\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"7651619c698a2484\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"ea28585383f4bad3\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"87a380068e5e1038\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"7961b916cd9ad1fb\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"f93a9fbc6392c1a5\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"4318c201aa8bdab6\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"ff5f90f8174bdaf2\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"9435dd437d6f2d8c\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"34ef30d2d8df1067\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"55ce4ea53ed37d40\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"6e1abaf96c079b81\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"76c637592019461a\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"118c9560f3ff9f72\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"617c89823d6f38a7\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"44753b331c1d1939\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"26bb731c470428f2\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"d7adbf44691e4212\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"97909c637ca8b866\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"169003b2028e35d6\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"11de1b89f0d59613\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"102ad6d10db256c0\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"8730016ac5d6fa3c\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"e78882b8edc5595e\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"06bfb7d03dbda014\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"f53cfb3c36fd9979\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"0f2be4a57a41c298\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"0334775a5fabcf33\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"2dff4339e8c747eb\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"e24ff84d3506f934\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"64cf05f4f3a48735\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"b5ea68f6e8bfd20b\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"058d19dbd810465a\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"4dfec20a04450ae9\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"4cb87c6fedd68447\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"5bafee1884fa92e9\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"4c018dba471a6c2f\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"0c47f01cd0d8e39a\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"ed50085930d37bb3\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"aedbecf076dcda57\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"cc4bf5f0ab59c894\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"707f6a6ff10327fe\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"9ddc50bf40e25c17\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"d59cb3483ab2d13d\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"6531bb31e30ed544\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"9d0538a138f0b799\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"52d95fb8c400b1ab\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"92463e9aef3298b1\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"57d593bb09747fc2\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"9b740e5802707157\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"ad8d38418e78a06d\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"f59038c31550fcb1\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"9beb9b4bd60b43d2\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"560abff79b448237\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"7e72e165afa021c8\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0dea4dc170705b6d\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"19b1d52aa63bf662\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"5704d02b18d1d1b8\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"11643543e8afd713\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"f1ef7c9837b5860c\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"8db14994ded5b990\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"d164d8e59d242e7b\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"0994dabef8400572\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"cb067152a6bdb074\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"073339307d558e6a\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"bc8dcf2abc464362\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"bb34cd7ea4416503\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"f6d8fd7e5e45874e\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"bd6271651deae41a\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"f013547c7627702e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"fd75cb6f89484a6e\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"f350606b04b331b9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"aa716d1e4e9bea3d\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"be4616f046b6515f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"9a035665234a715c\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"5c5ad31a4eeb43e1\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"0661f77e7184956c\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"1e8b53e9ce6572d4\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"803f2586f77c0813\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"e2922e3af1b7d03b\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"ac46ab9ec03aa87f\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"1676ba467f332c9c\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"7f2fd632124d8cd9\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"9211ddbb52836572\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"b9e5522c7aaea423\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"78ea7b7785450214\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"16dbf48b4ea41374\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"dac8b44dfa5367bf\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"9a65d52ab2d2ac75\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"31d0a12d52ef1e7d\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"fd5ef7fbd15c3107\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"b2b13b19437c58a7\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"088c2350c6832d10\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"0897411f853b7220\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"e1d63cb7b78ccb3f\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"f35f00728879e006\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"5af2f9c4e615cbe8\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"591436e6d003fdbf\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"2ada6edadff8f143\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"216dcb5f347e240c\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"3ee310717f3f8889\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"8b2095c8db6642ef\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"e9a358bd2268f6d0\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"4a39dc154e6c71a9\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"550d5ef24bbb6844\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"c77bacab8443b214\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"30047ca8ae436d43\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"a693cadb0da528c3\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"e22cd5462d12ea3d\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"ab9c08063734309a\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"84a4dc00eec41c91\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"8b1c68dc4c8d7e4c\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"6c331daac2492ca5\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"0a41c2cb0418fae9\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"b8b8b57836ad708f\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"277fcae90f48b2a1\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"d1599714d14ba4cd\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"9aaa7a4696b734d7\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"50a2b159d96bfd27\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"888bd0aea25a9258\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"e9cfde820030f070\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"67c2f3b02cafa90e\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"f846bcefe771fc28\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"a5dbd1cb293735c7\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"585ebe138c9bed66\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"1eeeca38fb00058a\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"134e33e7a0197ff1\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"f4ac0d3b163a8aa0\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"39c7f3c9286ef9b9\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"07bcaaeb310a2c87\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"1a70df2b4959462a\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"6963a5c399bf2260\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"24b58b68533317f9\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"e8b7c39ab6610f08\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"3aa24e1d756e8d98\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"2fcbeca2cf0f5169\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"4ee4c62e2a59c0e4\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"9168b644b6fcba9a\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"e39445d87ec5bce1\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"49926338a4e6ee82\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"17d812e718349d18\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"c23fd0d7dafe9788\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"afe90e2fba57a4de\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"59ddf4ca33f8d4e6\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"4413f26495fc9379\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"776b188857634222\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"0201a47777572263\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a2a97afb251d8622\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"5dbc943d22eaa860\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"3587aa726d5f19a3\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"3077a282c3d442c9\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"29712b7e7cc1e210\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"2454717f4536eedc\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"42eeb758364eac77\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"58d20d1a84241a5c\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"b68c3509af30c063\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"b29c6672c75dcaac\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"d08f4e7f5812de94\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"e76528657e9c4207\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"d4a91cf6a7a17d97\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"b744f19f1ef84f48\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"20c756d94d46e72e\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"14c1f1c684f55d06\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"45beabd89394040f\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"7d0da66a20a8cf98\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"e5967dad0b10795c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"40bbf360d015c34b\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"1949b4de0c64bf71\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"250ab5e1ace70dde\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"eae646a700077f48\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"fda9e5f5c3384cde\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"f13da4cf4413d82c\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"841a9f67cf17a34c\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"bc075343e8f4b9b6\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"f89138e1c0661edd\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"fe78b3375b5fbc53\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"2611c3c4ba2edfa4\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"b6715b62bbde0c91\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"10a0286160c45f36\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"0ca7cd857cbe78d4\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"36ee810c402d0383\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"19dce114fb8718e4\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"bde36f6faf0b9dff\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"843c2199ff26688e\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"977775d2b2f7fb53\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"151a3018d9170c99\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"88ff4159e44b6ba0\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"428de6da1c9494c4\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"f08243a7a388e779\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"e6f60a58f33af98d\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"e0211e86f3b3aab4\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"abfd8910f17bc707\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"3e35fb7fd5f48580\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"b08eda38db7980c4\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"a40ef942c541edc6\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"ac2c6829f2c7e676\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"421129d52470af6e\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"0ebe7e33700f44fa\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"c8fa45a13f48aeca\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"927dde08a864a576\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"2bf86dd7c7aaa170\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"d8803d12d180eb7c\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"972c492303f863cb\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"2c988cb887c9e3c4\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"ade217be5249e4fe\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"eb6ecf1ba53d5b28\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"f12762a1cc474f57\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"c91c7e4134ae81d0\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"56137f7f94b1ef96\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"d79c27c4d3958d06\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"3e40e24965c7f647\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"1796fcf0f4e397c1\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"6abde8a08dbcd87a\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"a16f5a8c367ab436\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"4255dcdcde1dcd50\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"0e00696932996bee\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"608f22aae0ba9592\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"3ff7cefdde4e7b02\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"fc2ad8c297c34908\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"6093c332213383b9\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"7a6d6ef10d81bb59\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"fe228405b8732d2d\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"ae9987ff12d2c639\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"bbd20cfab5cf44f9\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"806db8755bda8b1e\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"2d9d4a6c34146232\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"3831dbbaf3bd10d9\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"430399f6fe1eb3f0\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"bccbfe9bbb8195ca\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"6d6841333b59d261\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"91900379aabca706\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"2de6a5cfd31f8c01\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"6a76e6dfc1a9fc16\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"c2109f0840e64d95\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"376aa12ab77f794f\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"830122374b35b0cd\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"bd388196bc5cf643\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"0d29e22c6a9d0759\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"017f003191461c8a\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"9fd30a2b6111189d\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"43a59b91b8f0ff36\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"6207ea51fc24eb33\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"a11db3c61805597e\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"6648017a0230ead6\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"41bd564560824f85\",\"/knowledge-medium/src/plugins/geo/index.js\":\"fd07b75a701c76a3\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"fac70c84dd900f69\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"b60f7ace019bce00\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"9d52b8e1ee3d699c\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"f452e7b96c76cd06\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"19b117b9c573346b\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"661a7804fb26912c\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"cbe77694165643e9\",\"/knowledge-medium/src/plugins/geo/query.js\":\"34b422404dc28fea\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"1832b45a39e610fa\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"16294a346a9c3378\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"562b8d319d23ddec\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"2b5e2fc1472fb641\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"0993d042067d7345\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"250a2aec92d6accd\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"71178d1a4e35bb04\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"a0a9054826b5349c\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"3acc7b49de8825bd\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"7b9e4620e343feb8\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"d2122ca13b6758e3\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"c9eb9169374ac7ab\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"8d97b8bc846b9541\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"0176cc554a8116c0\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"3153a17002640adb\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"c69ee8a477574bb2\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"b774b027f7433557\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"2b67ca483235f38b\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"0e5ac251b0e27356\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"3c7d4f5789b6c51d\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"caf0055ad29046e0\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"1f13485a5df4c061\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"9b77471b3b449fcd\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"651fa3f3c9c92256\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"6f81b27f1ad26c7c\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"e99f450c56f702ab\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"5ab7aa27e8a7e9e9\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"072c21f4854ca1e3\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"1d0da6f3606ea436\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"0ee6ee834cbd6376\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"b9d623f71921b318\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"f240cfefb9d87549\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"fa708c2a42f71aa4\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"c902abc7706248f3\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"f871a6b5255317a1\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"68934052f2a654f3\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"bf6e5d0d63aaaa90\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"47206c43b55a44a7\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"48ff89e410bd8a6e\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"8160b5afaaa0561c\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"8abf8e8d9f900671\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"23ff5fa95428849c\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"1d0c2bdd0d6dc8a5\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"65dd60a1d612062f\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"ec7ddb52918066a9\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"9ee1351162e5dc07\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"2e61743f11d82b84\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"17e50450c52477cb\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"c081643237ef5068\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"df0ebdb0e2b932e8\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"f19a47c6dcf2bb22\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"2a35515bb7515a52\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"cd02c131607176a0\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"f40d91887345c00a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"6c9c0ff1e7511cc0\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"f88323f93572d34f\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"3cfc6598b942cf97\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"09aa61437a26e232\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"4989b40e4623847e\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"fcd566cb7e99929f\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"27d11bbd607a8ac6\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"202869dcaca12ebd\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"1473dfea2858e166\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"0bf759354e9f3a4e\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"91d5b02717b417b7\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"fcb5d0b16d0f8d84\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"d68a0509197b5045\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"a434693f6f919e83\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"1db907341a0f1ead\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"1cc69734f7b808aa\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"9820bc8227cc0bfd\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"35dfc09634fb9ba7\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"c4a8d81fbb6d87f0\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"201f8f91a4742ecb\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"ee91506f5713e9a8\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"b06a4a06aed4835b\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"9d79a25efdeed867\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"dd761c66b1a75dc1\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"63d6bd2b7904781a\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"64cadfb4b9868dbb\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"90c057f2a3fb7552\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"d6ea1609d1deadbd\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"6bcd5bb679f93d30\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"1fc91c45f5ec9520\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"307e4392e5a6be59\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"293890ba4e1b94bd\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"44368432753b5fa9\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"c3fad4ad3b55d7f7\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"d1d1cae6cbe67908\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"82abfe7efb1c7663\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"415bd042d4169e12\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"15f5a3abd1411840\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"ac81cea0748bbfd6\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"43a069b47d7a83d0\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"731140f585c3274d\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"3b264d86a6bf3114\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"98fa513bb580a0d6\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"5c6cd0a2f2c56291\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"0cdc1209ab6d6fdc\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"be922f66626f0f49\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"2324b773afa1c256\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"2417ccd64898d9ea\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"767ce808b160214c\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"c958441558755d89\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"55880d7a6b15c386\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"f41aa662eb5f587c\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"f5eb62116d2fec50\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"e4fdece55e06d8fe\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"ac681c72206dbd98\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"cf58b1bc4a206fb1\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"43bf39cfc967974a\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"fbb0eabc3a7dce16\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"461b18c7a360f8ba\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"25beaeeb5f679992\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"fdf306d3c3b12a69\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"a2be12f3e387f005\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"6c521dd21bc9f3a0\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"cb2623d4a9401d89\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"d031dc793d94f772\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"e9a350e57c3a8c75\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"f4bad3173cc5e405\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"e356de0d105cae9c\",\"/knowledge-medium/src/plugins/recents/index.js\":\"88a1a9a7bb8b1074\",\"/knowledge-medium/src/plugins/recents/target.js\":\"e07bc575a4a85f43\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"05a419e4e44aff93\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"233602d60ade3b3c\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"d7c2b40d5c698a3b\",\"/knowledge-medium/src/plugins/references/index.js\":\"681ded5580bc0a6a\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"e23f487d706ab239\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"1a7d262a89d138a7\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"777fd7e5fcb3b5d2\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"7bf7cb777ef21464\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"ae7d069c7d2789dc\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"a3a4961e8b9345fa\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"e5e9fc9bf3d97849\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"6911ec9defd2c10c\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"9da2be59b94539f4\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"bb3668227af5b9a6\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"f8c08e7f555fdacf\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"6769669a68e3dc28\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"6cb47368a0b5a625\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"15995242324b4e18\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"1f810533b7798e1a\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"001686a92c0b7a3b\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"9a8fab8e80bc15a6\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"b4bf57c269d88554\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"f4a62e5dd3d1e37b\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"3be6bdcd9c79e1c1\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"9c0705c3da3feb90\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"3f9487df16e078db\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"dbce5abb4431cd15\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"57cb41abbfb4faf0\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"46cf00904a400079\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"02c71746db43c01a\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"b601a7f566ad0bd9\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"237fdf458cc756b0\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"4bd47fcef85309ab\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"b4b4508aa5729cc7\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"a2eac848381182ae\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"25b6c4bccb70cac6\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"5296e1f6d7bb01e2\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"8c2ac71b8a8ddc77\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"365518ef0daa54b3\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"1a1e66c620566201\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"3bb2a2d7fa9ad420\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"9108c9a349ec3a3e\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"8defcb0df6ef35c1\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"32fbf76d833dd8f9\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"d240195a0e851f84\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"3874c52db7182bf0\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"bebed838f7ed91ea\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"0de8c80ce7328690\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"26314d9281c1ac42\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"7458e84a8e48cb68\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"85068d3307057b53\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"ca71647d5479b47b\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"2ac9b60629b5912b\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"ffe9f25bcceaf960\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"32845378e1e3699b\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"3c8a5e5f4fd1ecf4\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"53c0ed4e11938dd4\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"ce5b2f6a6c2270d8\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"e7b7e0a56fe26efa\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"4351f26cc1ce9637\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"23c53da89bc2a7dc\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"d07ed3abc2aac5f4\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"24876510b4dfe6d9\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"60a6fb315ea4d9ae\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"b4f7d3e7e15194f5\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"b9d018acbc03bb1e\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"f423cb62536ac9bd\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"c4e44ba365f7a52d\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"ca30de717ae40975\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"e99d0d770a6f497f\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"94d9b16a1a924c7e\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"fa4fddf361cb1299\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"00d8755637513f03\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"cf5ae110b42e782b\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"091b7ce6089b05f8\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"f7e69adedc9479e5\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"55703c6bc65e3831\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"d5440002da8656da\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"ae9e404d8a97a708\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"cedf79a728e495b0\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"090aecba791bdd7d\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"cc51aed0a0d5e760\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"33fca2587e8ed46a\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"b882d9d4730fcb2c\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"cc9e1a2f82cff120\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"e3216db116653d34\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"ae13b6ebef74a4b2\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"512d40d3c6cd6058\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"5cf6f0def2dd8a93\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"f5d2daa376d9410d\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"7bfeac31b34da91d\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"089d442b6ba7e942\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"2557bc0315bb7e58\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"7f6c07a0806019cc\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"e7160220ed381537\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"79941f8cc623835b\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"92db838870fe00aa\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"cdea30648ad7224b\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"a3fd4c8c4c0f0cb8\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"64e60c4d8dc8ddae\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"388e238e80fc453a\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"65e41029871a848c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"d6df9945ab8202aa\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"1021a429645a41c6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"9c3badfb3087b68d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"021123b51addcc67\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"2d079fdc60d40815\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"c743baab711bc97e\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"11be99e3ce99aacf\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"f67e8a9c3722bfcd\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"07281dd20c1f31dc\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"938b21e40bb31867\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"1ae417d8016cbc21\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"4283648869e76d66\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"5c830088ba81a685\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"00bc32d88db19174\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"6fee08ef2d868583\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"de67d3dc7daec7c3\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"ad2ebfd530f55f37\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"68c23f56f8a1b4f8\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"10d2ec492b49c342\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"4f134fc3197903e3\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"507c1ead4c745834\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"a08407d9ed4d310d\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"5fad18c46bb19c91\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"1826cf309495febe\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"bd3fad21cd4d51c2\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"e363e25eabf3842b\",\"/knowledge-medium/src/plugins/tables/index.js\":\"1dfeb2b00f655725\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"f223b4b8cadf863e\",\"/knowledge-medium/src/plugins/tables/model.js\":\"8ee52a6467ddbbaa\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"f61f37b7ecd9a555\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"eb2e93c64880cf9a\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"553e93f18b0e332a\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"9e839ec72d98e877\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"5518b731f00ecfa1\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"1f9c2f360c145196\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"bb5133003842764d\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"5ad41544b565c53d\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"02a2664181e66d3b\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"1cbd54873416eed5\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"abe4e024c42a1202\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"374e262820c7c82b\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"a891b7c939d811db\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"ec43436417c29b3b\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"a487627fff87afc0\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"6b12a7e3f52b5eca\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"ec3bfd44b05eb0f8\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"e2e068062e92c2c9\",\"/knowledge-medium/src/plugins/todo/index.js\":\"7792ef53bb9faedd\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"4e13b42bd7e3b294\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"6620820b2fc882a2\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"011ba093a3514e41\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"ebf355aab18cdba1\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"19239270028809a9\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"7c8d42f4c7df38ac\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"5bfdd0418851634e\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"e5b2f7ac56e5fd77\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"82da103456719488\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"28afb753549ca956\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"9f1155855a931488\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"3361027ea3582af9\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"7505a097890a3347\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"960200ebf9473ae2\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"3ab476dddc1f4fb8\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"3724a36bd51471a7\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"11f504c4ec1c604c\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"336370d710f05c25\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"a44ecf19e8b4a513\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"2cb558fb17d750a8\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"e9c9362b5ee34daf\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"a594fa4a8fe09719\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"2dfad90c3fecd46a\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"65c3600592fed6ef\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"c92bdcf8398c6fc3\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"696f67f908c79f08\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"4b4620eac3259216\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"99e2880df50e04ac\",\"/knowledge-medium/src/registerServiceWorker.js\":\"055bec05e73be813\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"7e5841f84c99efbd\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"d7c1555a4c1db5af\",\"/knowledge-medium/src/services/authStorage.js\":\"2628fc25c45100bd\",\"/knowledge-medium/src/services/powersync.js\":\"bbca301728385046\",\"/knowledge-medium/src/services/supabase.js\":\"2e38826ebbd7339d\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"a867c30f9ee3a032\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"1604ac8e0297c967\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"7214fbf055d033fd\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"fe5b5d822957791a\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"8c945208e39d5a68\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"bb6658449cdfc8a1\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"6b073e5312b956f5\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"61c74b688a8b6692\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"2e1c3726ad43bafb\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"c5ab79bfef08c539\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"ade1a8f7e7782603\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"d68404e66314c000\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"8198087be955abc1\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"e33b6b6ed6b72cd8\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"74131467c752a160\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"d62b8d7c884256da\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"eee85f9c9da96b03\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"5c43bd1d6acec91e\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"de72f7c875cc9351\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"0ed5e0811d182017\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"229db5586f5efb75\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"148fdb1b04eafce5\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"f856c07ded07e584\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"4131238acfbba7f8\",\"/knowledge-medium/src/shortcuts/types.js\":\"d13670b25289b962\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"3c7779e48d6b05e0\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"71a4589eb7abd480\",\"/knowledge-medium/src/shortcuts/utils.js\":\"65ff6ceae9722ec5\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"3dc7edfd3e53290e\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"daf5af53a65bc367\",\"/knowledge-medium/src/sync/byteTransform.js\":\"0c4cd5ec03d14987\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"eb05aa2a98398b09\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"8ddbeafe24eca461\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"4ed6834067646605\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"efa7817fd2ceb4e2\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"e17cbc7fe0f20e2f\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"b11779796c7ebacc\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"fcbe21676722d028\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"c78c5c109dba49d6\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"9626ee58829d3f17\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"c8e4b0ca8535cdcf\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"4cacbfebf918c8a7\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"ff47314227867b0a\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"5d187378d66cf293\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"bebc181a5c61b53c\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"eb00578d90d291ea\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"573e11ca7c86ec1a\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"ab487506ace51d0a\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"5af30c83f8c596d1\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"ff98f7cb5defe903\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"e5a77234a9b49e92\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"5a590e8b44f8b74d\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"296f89a0bbc77498\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"7d4603e5ca072011\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"31753e979f09398c\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"203f3794124cad16\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"dc30dc714d81d884\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"74b39ff5ed3005b7\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"511144fedf3f23b7\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"3755879fabea26f3\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"9babae26938c7de7\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"413fd716f3938e82\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"a66f5a594a44b7e6\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"5c59d4933f0e9311\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"deabb12d143f2d33\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"26c9e10a27c33c81\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"9144d25f01e9fb36\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"2814916312f4e0a4\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"362fdb589415e4d9\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"293672355396fe67\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"0b5bd60a545dcfe6\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"3a23550e9db7455d\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"28a15734a70e382f\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"b498b77529765b7b\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"b93272be6aad384d\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"fb5f20be68e8b3c9\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"0ba745fd7ae06272\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"beb7363a03009dcf\",\"/knowledge-medium/src/sync/transform.js\":\"7c6169d43e198f4f\",\"/knowledge-medium/src/themeBootDefaults.js\":\"0a7b74b3c678569e\",\"/knowledge-medium/src/types.js\":\"610b304290343443\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"4bd0e196bd36a087\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"175499f8d94f1618\",\"/knowledge-medium/src/utils/array.js\":\"d071550785abb919\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"8137a3a6007d9765\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"b8d07aed36d8beb1\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"b98d357d250a8efb\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"ccf21a6e0f5125ed\",\"/knowledge-medium/src/utils/callbackSet.js\":\"8d349aaffa36b225\",\"/knowledge-medium/src/utils/clientId.js\":\"b22085c450db1baf\",\"/knowledge-medium/src/utils/codemirror.js\":\"72fde01d63a9a870\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e3ab6a67ad878793\",\"/knowledge-medium/src/utils/copy.js\":\"1dbcbadc68e96ba1\",\"/knowledge-medium/src/utils/crc32.js\":\"6c5a4122748546f2\",\"/knowledge-medium/src/utils/dailyPage.js\":\"e28b24aa79a7dea2\",\"/knowledge-medium/src/utils/dbForensics.js\":\"a6100803153f3382\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"9944ac22d1aafde1\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"25a2d40d0ba0e66d\",\"/knowledge-medium/src/utils/dialogs.js\":\"a59a2286b533c9c9\",\"/knowledge-medium/src/utils/dom.js\":\"02574d46aa15f353\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"bc4637aa26c5ae40\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"b2fec58ce961288f\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"964384e731415afe\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"a11da238345642aa\",\"/knowledge-medium/src/utils/flipSlide.js\":\"fed6c38dbe639038\",\"/knowledge-medium/src/utils/fnv1a.js\":\"637a36227f11452a\",\"/knowledge-medium/src/utils/formatBytes.js\":\"8f7a76b44cb78b2f\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"21c2b5a63d1e868b\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"089fd722943dc199\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"dba5c228824c585c\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"b3fb9a28a1fcd0db\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"c367b3754230eb8d\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"e3bd7c934b92721e\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"7335eb8a2f893f07\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"f841c92e740c2809\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"350855160cbcb66c\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"1044c49fdd0e1521\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"7a5d80147dc5cc43\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"7fe7d87665c9e3e6\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"6529f239df56b7d9\",\"/knowledge-medium/src/utils/markdownParser.js\":\"5d56beb1aa44f8e8\",\"/knowledge-medium/src/utils/memoize.js\":\"5cf9285f1bd406a9\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"aff926e73075ca60\",\"/knowledge-medium/src/utils/nameList.js\":\"718ce7dcbb5e0d96\",\"/knowledge-medium/src/utils/navigation.js\":\"2f3a12677d128b00\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"a594a7dee5076fae\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"9d1d482943ac44a7\",\"/knowledge-medium/src/utils/panelClearance.js\":\"5414c1dfa8a3fd5d\",\"/knowledge-medium/src/utils/panelHistory.js\":\"13a86b2961f15c60\",\"/knowledge-medium/src/utils/panelLanes.js\":\"ada854c8c0cbc231\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"e1580912dea6c417\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"846c5cbbffce34d3\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"50c47ba53ae72dbe\",\"/knowledge-medium/src/utils/platform.js\":\"7007cd8e18f35a45\",\"/knowledge-medium/src/utils/pluralize.js\":\"9e2f1c54e602a908\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"bb6bf45403220630\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"c5d3c9c2d0949c44\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"cd93c2b0fccb07c5\",\"/knowledge-medium/src/utils/react.js\":\"5de69b82dff40074\",\"/knowledge-medium/src/utils/relativeDate.js\":\"9d49938ffcb4844e\",\"/knowledge-medium/src/utils/relativeTime.js\":\"3e74f8188e64b601\",\"/knowledge-medium/src/utils/renderScope.js\":\"2581f1f97e48f806\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"9514457f43fbbd7c\",\"/knowledge-medium/src/utils/routing.js\":\"88f83f71f6181522\",\"/knowledge-medium/src/utils/safeMode.js\":\"1ea2ed5fe942e462\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"7c664cd937223d4d\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"3380fc5d4bc56a34\",\"/knowledge-medium/src/utils/selection.js\":\"57667ee5650dba0e\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"e27b7f8d9105fc74\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"6ec013035e9dd040\",\"/knowledge-medium/src/utils/state.js\":\"46ede46204f76a01\",\"/knowledge-medium/src/utils/string.js\":\"e7f66a9610b694ac\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"be1b0a23fc23c96a\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8ed4b3474d26f036\",\"/knowledge-medium/src/utils/toast.js\":\"fd56b1916f92681e\",\"/knowledge-medium/src/utils/toggleStore.js\":\"b1c68a20d59ecd46\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"9c39a3c569e674df\",\"/knowledge-medium/src/utils/userActivity.js\":\"3701bc55a4956c4d\",\"/knowledge-medium/src/utils/viewTransition.js\":\"31221f1657b30efa\",\"/knowledge-medium/src/utils/viewport.js\":\"179768c903339b5f\",\"/knowledge-medium/src/utils/webLock.js\":\"7cfe95bf2a886a6c\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"06bc929bd556ac5b\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"99674b141b541b35\",\"/knowledge-medium/src/utils/zipArchive.js\":\"5c0b3f89db18f141\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"396aabfc7e66ec8a\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"1563aec76af2cdb4\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"90cecb10d4925c5c\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"ceb2eb03a930ce9d\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"2bc12e52c7dd2db2\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"98a4609d5bf525b0\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"8fc52276cd624bd6\",\"/knowledge-medium/src/vendor/react-dom.js\":\"0c732a4533297411\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"912982ecc7d2d84e\",\"/knowledge-medium/src/vendor/react.js\":\"2e67772923d1e5d2\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

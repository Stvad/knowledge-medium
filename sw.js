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
		buildId: "5c665e64026d-00b0a82e",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"1e2f42fbb41f8c52\",\"/knowledge-medium/index.html\":\"1e2f42fbb41f8c52\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"c13433572ec64a46\",\"/knowledge-medium/assets/FacadeVFS-DLOcWWwL.js\":\"850f219ddf073864\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CCl0iEyf.js\":\"ecd1e7572ee8d153\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-Be4CRYBm.js\":\"a633cf7f9b8d8a9a\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-KNlBRldZ.js\":\"657c34b1f8f75733\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-D8QADiBa.js\":\"ca118d8edbdf7811\",\"/knowledge-medium/assets/worker-FAfYH73i.js\":\"324fd1561032e314\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-D7yui5HO.js\":\"d78abb933d2b8d97\",\"/knowledge-medium/chunks/app-BJ-4q7MV.js\":\"b17b53cd94879958\",\"/knowledge-medium/chunks/rolldown-runtime-CNOWq4Kh.js\":\"2d8d100f1a8f491d\",\"/knowledge-medium/index.js\":\"816ff8b3a59f24cd\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-yWk54ani.js\":\"9ab0e61c1c5c42e4\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-Con1Z1Ef.js\":\"096bef330ba5142a\",\"/knowledge-medium/assets/MemoryVFS-B3TIXXid.js\":\"074188e1e97c44a2\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-DqKbAnGG.js\":\"cc703f8a5f1f9947\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DKA_2EoW.js\":\"b98f404ac6ccf353\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-CyppMi_b.js\":\"1c2e8f008f569f73\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-D3LffMNb.js\":\"7788b2af5bc86197\",\"/knowledge-medium/chunks/FacadeVFS-Dl6dql2d.js\":\"b85cdce38d543801\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-B83onsIz.js\":\"3b2e5dec4f759023\",\"/knowledge-medium/chunks/MemoryVFS-CuRLWSaQ.js\":\"92e43b8829ec245d\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-BN-2fsNg.js\":\"68b034764f1b0484\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-B8R6LKP2.js\":\"7a4d0855edb2375b\",\"/knowledge-medium/chunks/Preview-BmKZd6LF.js\":\"a16b25798fa17580\",\"/knowledge-medium/chunks/babel-BHJmTJNa.js\":\"e63d95d8ac2f299c\",\"/knowledge-medium/chunks/card-DGWMDgFJ.js\":\"e64e414b0edef517\",\"/knowledge-medium/chunks/dash.all.min-DWmITN8V.js\":\"2ae14c5c8470b85e\",\"/knowledge-medium/chunks/dist-7W5OdZjH.js\":\"507f07f67325d1ee\",\"/knowledge-medium/chunks/dist-BvrWwRr5.js\":\"91c1df0f495d7ecc\",\"/knowledge-medium/chunks/dist-CRHP4BeR.js\":\"4e0e3d0b3954e5f7\",\"/knowledge-medium/chunks/freezeExtensionImports-DE6OcDBc.js\":\"c4672034ba795263\",\"/knowledge-medium/chunks/hls-CqFL_Jpx.js\":\"fb6d9d5c3cfa7064\",\"/knowledge-medium/chunks/lib-sLsWaEIT.js\":\"54ea87940a765649\",\"/knowledge-medium/chunks/mc-wa-sqlite-BY9KsUUX.js\":\"d6655973cf24c54b\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-BCN4wOwe.js\":\"9771063f74eaf6f7\",\"/knowledge-medium/chunks/react-BxbY3jth.js\":\"d59488f3938f4435\",\"/knowledge-medium/chunks/react-C1CPk5yw.js\":\"934f5c6f2bc8d517\",\"/knowledge-medium/chunks/react-CepMZV3A.js\":\"509fa22e2475f6bd\",\"/knowledge-medium/chunks/react-Cjm0-KKa.js\":\"389707b049e322ef\",\"/knowledge-medium/chunks/react-CmW878k-.js\":\"6d4f7a0d221bae26\",\"/knowledge-medium/chunks/react-DBU7qw96.js\":\"617e456c2ce109a4\",\"/knowledge-medium/chunks/react-DhudqpyC.js\":\"3294ebf10b99e6e1\",\"/knowledge-medium/chunks/react-_prV1qed.js\":\"67d649a00f120799\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-L8nBFyVc.js\":\"5b2ef98a4e673d05\",\"/knowledge-medium/chunks/react-dom-server.browser.production-BSG02GhJ.js\":\"36ce711a79e63080\",\"/knowledge-medium/chunks/react-dom-server.edge.production-Ce_bpWzx.js\":\"c4cf8ec65e2a3a2c\",\"/knowledge-medium/chunks/server.browser-C78q4XyK.js\":\"a4cb592ec75f71e3\",\"/knowledge-medium/chunks/textarea-CTnTbBcQ.js\":\"a39fa932c5d90b24\",\"/knowledge-medium/chunks/ui-bvVg7ItL.js\":\"5a311ef72e661cfb\",\"/knowledge-medium/chunks/wa-sqlite-Cwv2Ss0f.js\":\"573e560ca0344c9a\",\"/knowledge-medium/chunks/wa-sqlite-async-G_SXTMEP.js\":\"4da00ac7e3130930\",\"/knowledge-medium/chunks/websockets-D5n9J5zD.js\":\"82786b8d215efc0d\",\"/knowledge-medium/extension-utilities.css\":\"8703f2ada2d5de0a\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"041886af797b6e54\",\"/knowledge-medium/src/appUpdate.js\":\"28e022a4982ab113\",\"/knowledge-medium/src/appVersion.js\":\"44b07311fa9b56b8\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"cd8fe3b25d4a06ca\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"5f16e5f391ec48e7\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"c7f5eb75dc45638c\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"570049a85078a823\",\"/knowledge-medium/src/components/BlockComponent.js\":\"eb42f8ff4ee49e5b\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"42d65bcd0d6120fe\",\"/knowledge-medium/src/components/BlockEditor.js\":\"107e4618b9e0febf\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"9b7d750eb305c9ef\",\"/knowledge-medium/src/components/BlockProperties.js\":\"b179a37fa09688de\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"674e9b2ddd8feff8\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"7c8f7db901299aa5\",\"/knowledge-medium/src/components/DividerHandle.js\":\"c9d965dd945bad9f\",\"/knowledge-medium/src/components/DraftEditor.js\":\"ac3a7320ab6461e0\",\"/knowledge-medium/src/components/GutterPill.js\":\"9c72fe8218279e2d\",\"/knowledge-medium/src/components/Header.js\":\"63e375c8b501bdbc\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"570e591877bd6b34\",\"/knowledge-medium/src/components/Login.js\":\"a92ff91e55df05a6\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"407c6b57c8ac2be6\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"6e88de8851454ea8\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"6c058677a2331532\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"0deebb8b8b46f750\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"b006510c14bc4586\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"0dd16bc2f5858f5f\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"613c2d0b541636fa\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"e19ca1bf0c26a48d\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"bcd393ec608acd30\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"52ffa4e86de288ff\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"8540b6c07e49cff5\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"08626f8e304189de\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"41aec7d8a845b5a3\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"82ef0b29d9655260\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"cc8fdf8f923da89a\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"b359231069635f83\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"46a19284d8e1871e\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"a272f60a2efdc805\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"128b351027c92879\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"d59f8791bd7bc9eb\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"9688d9595b8e816f\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"6c248fd558c2b2bb\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"4c17593bd211d95b\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"06bc787e978c68d6\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"a1df6a9200d440e4\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"e17432393557df30\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"21200945e8946db4\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"24a64591186389fc\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"be34101a369628c6\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"90cb441c8a3316f4\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"eb0ca4a664ed4777\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"858b282b247c0a5b\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"1167f75b94a2d958\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"59099804ab97b6e2\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"07089c3730760fed\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"1c593c51beee02c5\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"d756f1aab2887a56\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"2db904fef0f3c4c8\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"5400e993873bdff8\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"5b6535b7bfead9ee\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"4a7a8b942eefc008\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"a398c19f692dcdef\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"83bf8c1716e59064\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"b9f0f16d32b5975d\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"789f5afb6c5593af\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"99a84c10f313d5fd\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"b1bcbc2c20104e40\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"8bcd06fd8e115a55\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"b709de1f16a8fbc0\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"db539ea585653135\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"054cdf1f401953a6\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"0b531b20e9b9cd9a\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"241697e97e6b0b6b\",\"/knowledge-medium/src/components/renderer/fieldCreationKeydown.js\":\"77b432334006fbd3\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"9eb301f080bf4fbd\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"9e146adc95ecf39f\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"0adee6056865216e\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"25bf0f4eb9c991b4\",\"/knowledge-medium/src/components/ui/button.js\":\"87bd9f355972fb1f\",\"/knowledge-medium/src/components/ui/card.js\":\"f76541a2d64417bc\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"14ad6217aca92d70\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"8e4759a29fd55931\",\"/knowledge-medium/src/components/ui/command.js\":\"a9eb5b24d517dfee\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"09d6b7d98a5e5fb8\",\"/knowledge-medium/src/components/ui/dialog.js\":\"38aa0c21dc0b31c0\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"cd89bf329a9e7688\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"89ab5decbed42d98\",\"/knowledge-medium/src/components/ui/index.js\":\"147af097a4ab1e8f\",\"/knowledge-medium/src/components/ui/input.js\":\"ba14d55080fe9e42\",\"/knowledge-medium/src/components/ui/kbd.js\":\"e9d7247b3bf407ef\",\"/knowledge-medium/src/components/ui/label.js\":\"a475fdfcde1b5348\",\"/knowledge-medium/src/components/ui/textarea.js\":\"7186641e1163cea1\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"35618e1e09b2bc9c\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"d4a25b5cb279a96f\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"b78f8bd5c0565ccb\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"f792a90bc085e9d0\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"bfc552ee0eaaea62\",\"/knowledge-medium/src/components/util/error.js\":\"0e5a717bddd54d94\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"21c8e5acee122003\",\"/knowledge-medium/src/components/util/suspense.js\":\"00d2413021e0323b\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"58530c2974846095\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"3af623cb7359f5d9\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"f06ba966ef3e4744\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"fda9537a5617e179\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"ca71f7d70e7e8986\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"af75305c281d3e6d\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"14db89e9c0a7a6b7\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"c846d0545934bb1a\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"b29e4b16fd124b40\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"c61b2451edeaf188\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"98af19ffd26d95d0\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"f845036d65c5b50f\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"d1a81141c764a23c\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"58568aa186ddc2c3\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"76b4a7a1c6f86ecb\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"479901ec7166be95\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"57c8277ac96109d3\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"b36b00141e8162cc\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"694c008c17713f61\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"92913d3b770e9793\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"eeb9468ffcf718d9\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"4595feb9c889c9c6\",\"/knowledge-medium/src/context/block.js\":\"bb73e6c8dc0822a7\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"f14c5479fab72a5f\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"bcde6f3f8472d4b7\",\"/knowledge-medium/src/context/repo.js\":\"d966401b015f9764\",\"/knowledge-medium/src/data/aliasClaim.js\":\"8c578ad7aac7558e\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"327ba002b04f18e9\",\"/knowledge-medium/src/data/api/blockData.js\":\"6d3788ab2bb53241\",\"/knowledge-medium/src/data/api/blockType.js\":\"1721586507be0a75\",\"/knowledge-medium/src/data/api/changeScope.js\":\"390fa5334475cce8\",\"/knowledge-medium/src/data/api/codecs.js\":\"968ef58ea6a2a473\",\"/knowledge-medium/src/data/api/derivedData.js\":\"e84c4f3d65ea6115\",\"/knowledge-medium/src/data/api/errors.js\":\"7bc4de7b63707485\",\"/knowledge-medium/src/data/api/events.js\":\"36bbaa7274df83e7\",\"/knowledge-medium/src/data/api/handle.js\":\"6e4b0fa76b81118d\",\"/knowledge-medium/src/data/api/index.js\":\"68a0d3c82b7e7a1d\",\"/knowledge-medium/src/data/api/mutator.js\":\"af6bd3d6b01c135d\",\"/knowledge-medium/src/data/api/processor.js\":\"df2bb7c53a4f7979\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"45508b57b742ba9a\",\"/knowledge-medium/src/data/api/query.js\":\"4dddb30b6744429e\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"63424badb9c85884\",\"/knowledge-medium/src/data/api/schema.js\":\"6e4b0fa76b81118d\",\"/knowledge-medium/src/data/api/tx.js\":\"6e4b0fa76b81118d\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"92e0456d4edbae69\",\"/knowledge-medium/src/data/api/user.js\":\"8a67bac3bef36e86\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"d183f6cd999e3af5\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"9ecc79c2dc28dd3d\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"910849b86e7992e2\",\"/knowledge-medium/src/data/block.js\":\"d5cc44d4ac9aa8f2\",\"/knowledge-medium/src/data/blockCache.js\":\"e863229a4cafbf36\",\"/knowledge-medium/src/data/blockId.js\":\"6915f8f38be567e2\",\"/knowledge-medium/src/data/blockLiveness.js\":\"c89072ccf4e1d90a\",\"/knowledge-medium/src/data/blockMerge.js\":\"5b62f68881b0f2a9\",\"/knowledge-medium/src/data/blockSchema.js\":\"574120704352a641\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"d959dea45408bac1\",\"/knowledge-medium/src/data/blockTypes.js\":\"914c60f81c7726a3\",\"/knowledge-medium/src/data/childrenView.js\":\"fd64b6d571aa21ff\",\"/knowledge-medium/src/data/clientContext.js\":\"a39d21d7c43cbb8a\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"0c308acfcaeb2a98\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"615015c66d896347\",\"/knowledge-medium/src/data/derivedIds.js\":\"de735d438f6d764a\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"3eeb94c9fc5a5fa4\",\"/knowledge-medium/src/data/facetBridge.js\":\"d88fd9352cbcac71\",\"/knowledge-medium/src/data/facets.js\":\"06e0218e4e4af13e\",\"/knowledge-medium/src/data/globalState.js\":\"4e25ae1dc1ff7bee\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"56d1d8b9c7d55ea1\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"e96446f3db6f8bcd\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"5566e60601dc229e\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"c8578d171054df13\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"05ba09284dcb92c4\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"e340ef2a19e72793\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"e7b36c0c595b2f3e\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"dc848118d8f925fe\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"548288bfadb9ae98\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"e773d93b0aca7211\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"d772e1560897229c\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"9ae2b29e2bd26382\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"a59ab3cb19ac4cd7\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"260d9e31ddeaffea\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"ad391362c898401b\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"bd301605185363d9\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"7a559bf926c920d8\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"10993b1a1588ab87\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"b37edb5be30974e1\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"faac658c05cb9aa9\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"e5bacd5414705339\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"d43be28956fe89b3\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"a017dae928f599f5\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"29d5f545ca97a9f6\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"bf742032a17da025\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"fa9e4599c886b527\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"4638a2ed484153f4\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"1e0e643a5a38c01a\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"c68941feb356236a\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"891527fe2b1ff54a\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"0f12ab22976bfeff\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"e0460d4a61cf419e\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"9689e8301e0f4941\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"7a41e45321a38be2\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"cd00c2f1bc1012af\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"38fe59ea32cba058\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"2d5d4a142e746a55\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"ec85a5b2ec58eda6\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"f6d44ca9368258a6\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"ad8b8c7d4d472597\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"91f5c9c02495acde\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"72dddc21da109b83\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"745e510775a7281e\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"e966f9f82d0579da\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"13ede561c2632071\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"0695fed8c954c703\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"9f3d6d7d1b9a1bfb\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"ce5e143281165765\",\"/knowledge-medium/src/data/invalidation.js\":\"5bedfb37b8757be4\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"3d60add330908270\",\"/knowledge-medium/src/data/kernelPage.js\":\"a1c40d0c034822a8\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"79b2b1b67e845de4\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"34ba5dede785895b\",\"/knowledge-medium/src/data/localDbStorage.js\":\"dbdc4666c937fc26\",\"/knowledge-medium/src/data/localDbVfs.js\":\"cc6c31dcbab82bb7\",\"/knowledge-medium/src/data/localSchema.js\":\"249eb63d68588714\",\"/knowledge-medium/src/data/maintenance.js\":\"a70857164ff0317e\",\"/knowledge-medium/src/data/mergeProperties.js\":\"cf4e0aa7f9e086ac\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"eb31f98a6b2b42e9\",\"/knowledge-medium/src/data/migrationsPage.js\":\"b4292693137aabab\",\"/knowledge-medium/src/data/mutators.js\":\"12b01f8384f2a837\",\"/knowledge-medium/src/data/orderKey.js\":\"769990182e407e88\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"d024ad9c1148093b\",\"/knowledge-medium/src/data/outlineSurface.js\":\"159c02b4886b45af\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"70994047e136d18f\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"895efece978ff529\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"d67a5cc1c6faa768\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"d16bef9b5251df57\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"a21de1479d5c6549\",\"/knowledge-medium/src/data/properties.js\":\"de1ca1119013cd57\",\"/knowledge-medium/src/data/propertiesPage.js\":\"2213253f219f7aa6\",\"/knowledge-medium/src/data/propertyChildren.js\":\"8a9fa16c89a71107\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"5519e501cc42b789\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"b938f2e8384de3ab\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"6442c2acd0f4fb71\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"02bc83d3e0e63c74\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"c3e99a7800104798\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"fb4f7e9e0dd12bf5\",\"/knowledge-medium/src/data/propertySeeds.js\":\"b44c1b06d416dc8e\",\"/knowledge-medium/src/data/recentsPage.js\":\"117f50495622ffc2\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"c775a0720c891ef0\",\"/knowledge-medium/src/data/referenceBlock.js\":\"f8edb2f423c41e65\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"d8e816acb4f070d6\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"ffebf8de56e4407d\",\"/knowledge-medium/src/data/repo.js\":\"192b438bddc22cb6\",\"/knowledge-medium/src/data/repoProvider.js\":\"aef8d5566f71d781\",\"/knowledge-medium/src/data/rowProperty.js\":\"23044339379e19ca\",\"/knowledge-medium/src/data/searchFilter.js\":\"652d25a9b2f38beb\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"6e3d51a9c93c13fb\",\"/knowledge-medium/src/data/stateBlocks.js\":\"fdba88f821682daa\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"7c469e60bf083c80\",\"/knowledge-medium/src/data/structuralInsert.js\":\"b5af3762757733f7\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"81be0a766c1f2f0f\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"19d9e2ccf9bff91e\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"d94d077d8146396c\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"f776aceb5b526275\",\"/knowledge-medium/src/data/targets.js\":\"73d6d77a06f6788e\",\"/knowledge-medium/src/data/typeColors.js\":\"8495e8fbfea3d2e4\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"f8736f3641f81bf5\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"23c3beaf5f8e4fed\",\"/knowledge-medium/src/data/typeExtraction.js\":\"3294c57d4e1da9f0\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"f5b26e433aaf16c2\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"5cb04efaf18ed93a\",\"/knowledge-medium/src/data/typeSeeds.js\":\"d2a0fa8eea3a7596\",\"/knowledge-medium/src/data/typeTagger.js\":\"28b378130a43488d\",\"/knowledge-medium/src/data/typedRecords.js\":\"5db85061b1998e85\",\"/knowledge-medium/src/data/typesPage.js\":\"b692bd03656d4956\",\"/knowledge-medium/src/data/userPrefs.js\":\"76f3fe0da8b795a2\",\"/knowledge-medium/src/data/userSchemasService.js\":\"d809fc79f2ffaf21\",\"/knowledge-medium/src/data/userTypesService.js\":\"537170e2f9867c88\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"ef53ed205769299e\",\"/knowledge-medium/src/data/visibleChildren.js\":\"53d302f1a3e5a249\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"97d9281b2332708b\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"9111139b4a6969f4\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"71d9d065702ea105\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"5036b01a3f9bb890\",\"/knowledge-medium/src/data/workspaces.js\":\"b7a83216726b51d0\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"cf432c39bd27377c\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"e816c3aa0cae8fc8\",\"/knowledge-medium/src/editor/atTrigger.js\":\"162ec66ca115cd54\",\"/knowledge-medium/src/editor/autocomplete.js\":\"5b2d9ae188ceb37a\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"eb34a4bba79595a8\",\"/knowledge-medium/src/editor/contentFlush.js\":\"05028b22f389a2d2\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"48aec8d04fbab430\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"ba60531482eaddee\",\"/knowledge-medium/src/editor/insertImage.js\":\"dbd4b04bf9dc095d\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"f858e21b62079b44\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"154216d41fd9315e\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"e1b201a9a35e4a85\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"ce0a857a5009ca00\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"a2af409e73fdb6fa\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"e36c884589305afd\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"6eefce7e76646f02\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"95a68dd8df7f424c\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"9152cdb591e5d010\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"c98a0c7f67da4a6f\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"54a31e574a8fb2aa\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"db5cc728bb86cb3f\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"d691665ceeb16bb4\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"1aca564639b63e26\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"f300c498acc6353f\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"753067e5d277d99d\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"843d8d6d1a03949b\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"9589ae921ab5b88a\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"39b32fb75de56e88\",\"/knowledge-medium/src/extensions/core.js\":\"abfdadf7c6c0b82a\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"db65fa8362b7aa3c\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"e052cf35efeaef54\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"a51a8e5658a5a665\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"5367e779b0a17b04\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"01c306658ac03f59\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"a95ae5bee317fa12\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"ea3dafd0165400e7\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"4147e8b784c35357\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"8c628e4c199f08e6\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"b5a198fe411891b2\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"b1da2d757edd1c08\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"7a8308dc413b1bd8\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"b99b1e89edc4c1af\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"f99c142e30bbb454\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"02e94023cd77b9a3\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"0f9e92d0252d97dc\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"198ccc9f37df221c\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"80365d37ea1ce0df\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"5f5810917b8f7b26\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"0cec580f6b2742d5\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"b7da027c5d0a084e\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"03a2151857b40046\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"e7a2d8305088a040\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"2aae60fc5c855bc6\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"b9c0fc06924147d5\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"5bec85543c5a6b7e\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"b6afc05dc6bc14d8\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"683fd50443a76dce\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"0ab5790e722f0e8f\",\"/knowledge-medium/src/facets/facet.js\":\"e21143a8d297bbfe\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"82a0f1cca1ef5dab\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"f44205c7d8390478\",\"/knowledge-medium/src/facets/togglable.js\":\"a8378da82952656d\",\"/knowledge-medium/src/facets/variantFacet.js\":\"0e291fb169212976\",\"/knowledge-medium/src/facets/verbFacet.js\":\"56e6cef1a4a9b633\",\"/knowledge-medium/src/hooks/block.js\":\"647db15e2a550538\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"57b581a89edbe3cf\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"4605f9f0e3c7b79b\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"5a0a1506bbcb4b7f\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"d714e581f64e8f45\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"4666b1d5b7b3f732\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"d9090cffa201e24e\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"de8200fb7e4ec1f0\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"fb4a7798a9284aa4\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"58d904bab2e7352d\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"8120b108722290c2\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"178ed48cc4b9c53a\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"a93b861ba29ea2a4\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"33f4fbe93e1458de\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"cb5eb1dfa137a7db\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"4c251ef276b49762\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"063d33df6e5124e4\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"eef08e4a6b008028\",\"/knowledge-medium/src/lib/utils.js\":\"e4ad61d9762c99b9\",\"/knowledge-medium/src/main.js\":\"eda4e3547f1cd5d5\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"82328d0dae83b1cd\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"d097cd7de2ae1b20\",\"/knowledge-medium/src/markdown/context.js\":\"8ed53afbd5288b42\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"541037e9f5bd6992\",\"/knowledge-medium/src/markdown/extensions.js\":\"6ac883467765a119\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"0fa1e35e2e756766\",\"/knowledge-medium/src/minimal-editor.js\":\"38d3e53358559ee3\",\"/knowledge-medium/src/paste/armedCut.js\":\"ee3b6c0313dadc01\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"123fe7109ce2f690\",\"/knowledge-medium/src/paste/clipboard.js\":\"cc2d40035f1a2ced\",\"/knowledge-medium/src/paste/decision.js\":\"8b37f5039e7a3e5e\",\"/knowledge-medium/src/paste/operations.js\":\"822d212042acb8e1\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"f638b579cf5bb359\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"18c54d44e4a2f34c\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"64b14e01b9a27a92\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"736e1289c74a2ea9\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"850d73b29d5fddf3\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"ab2c669d25292d1d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"f8326177658f093f\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"e813e7fd79723875\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"3de7981168afe5c7\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"79c20c418d434070\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"d37859d3c1f59f7d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"f07a123ae86aacbe\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"8693609d8b7e8760\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"b0fbc3902766677d\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"eb7987a9f17ceca0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"a7ceb092d16edbc9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"9b1e4a5ba91cb869\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"031ff98c336033fd\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"e57f178039a33a13\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"b1cf805a636b58a5\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"c9fb9bc5e2e143f8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"977e0da8bedff9e8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"ed2208ae6b2a7907\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"756b1f23ee7bc235\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"333b53e8b8ed82ea\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"797da8d1cfb14f89\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"e9dba70233518f10\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"ed39701bfefebe48\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"cac9fbf7abe5f408\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"e6eee0917a25ed7c\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"93598abb177079c9\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"52c398f5a7b1abc5\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"d676a7a662f19fef\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"f338f13b0223169e\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"5c7eac9b509ab0b9\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"8c5875b27e24278e\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"6ac6fa4423732e71\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"122701207c19c0c5\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"56912069bcac657f\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"64cabb846547e762\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"701b73216f038469\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"bdfa0e0aab8b624a\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"256968066ccf3419\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"5f284464d1127e6a\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"a2ce5567cccf9215\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a0953622af6fec14\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"741111e8a1b31a2f\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"490e8d82d8782b3d\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"5cb09275bb342f6c\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"acd5071d2984bcc6\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"6e5b73e497947a04\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"e4d491504f8d9e8a\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"1a820614ac31ad80\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"41c8cabcd5279653\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"f1c04d78af805fff\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"ea3a2b58bae3bd7d\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"77ba52d820e86a8a\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"88727e82409bc35f\",\"/knowledge-medium/src/plugins/alias/index.js\":\"49377fb121b33c1d\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"98cf954cd598c72b\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"0c0ab0eb83caa4dc\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"b4a7b6dad7acef6f\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"f46439fcae71d8fe\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"3fa1b61fcbda73fb\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"56ba15d8fb07e6a4\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"3c910415d2fcaf6e\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"8bd3c1f516fe0dfb\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"072f7ab0a463b0c3\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"8427094b004bb7ca\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"c42ae1380b499f63\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"04c55f16217ed11f\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"251fd432938feea2\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"7252d068ca45238e\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"54380b4f1eb51839\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"111d54eee023421e\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"a2a24f788aa34bd9\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"232e28b2b497d405\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"b9c2106082d8994a\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"21f55649f90f6705\",\"/knowledge-medium/src/plugins/annotations/ownThreadPicker.js\":\"f4a5deb8be4d4c91\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"ff235e638cc55230\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"d4de0f939ec94d8a\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"baa5d2cd60b3a030\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"dd81833699717eb3\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"1b20d8f0ef2fd4f7\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"ce5e36aa92ceeb5d\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"72d38ea8560643b8\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"1a5a6226b77577e1\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"89959bd576fb299b\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"98ad427a47348d52\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"b6ab44c9b3289223\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"03253f81a0246aa7\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"de29493c3c430dda\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"321df6a71829d156\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"cea5ba33ae0a2048\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"7deabb0522e8e899\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"fad4808641cf7336\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"e0d2a1668e1cb9a7\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"53a7fe825aa9ba1b\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"6d4f2a93cb4089ae\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"4048c02efd050094\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"7e6d70bc5417f834\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"71226bb7977565fc\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"3c7f7aa578dc4b0e\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"890ccf6ee9216143\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"9d4759a580742cfe\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"f5dafbeae06e1b13\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"9444f1ab79136dbc\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"c1abb132cec7666b\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"daad1e0b5dbded0c\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"4135dccce338fe57\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"e8028da1dd889f56\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"fb667d7a80459dee\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"9b9bd03431d4c051\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"01106c38e2bcf66b\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"b8baff866ecf0290\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"869e01004a8d883c\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"0fc0b777a85c147d\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"20030874aa1ca2bc\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"31ba4a84469216ff\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"4ca7a3ed6e47af55\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"60b7d239fed8e040\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"6e3844272bd793c6\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"b2f337e232e067d5\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"006ebae35dfd4f02\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"15e693f2b8ce70d9\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"a1fd0270a45a7d89\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"7866803796512bbd\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"7468018531660abb\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"ee1b5760511f9113\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"30aecdd972b51402\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"c01da9a825d8040b\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"c0dfaa0e581caa32\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"c11846d133225026\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"f5d20d86d34e9aad\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"276d3185c4e6010f\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"1feb52c0b560ae40\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"edb9e66e59483135\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"fe240b6f555798de\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"ac6a80b309e78986\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"1940e640e411e91a\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"fc051bada5a97549\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"102185555ceb484c\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"0f5064dd647ed86e\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"f4492a0ddd445bb3\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"4d1cc36c6758641a\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"388283cde380630c\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"259d34269405ef7b\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"67882c7b5ceaff35\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"ecae43df1e90bb96\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"a5c97425edc95c58\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"fa3e781aa314c8b9\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"497be0b8cf100f98\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"96941ceba846ed16\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"dc17497d531d8823\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"b7059e1367a8e804\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"41ce4a7f575b44a0\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"79ed94ebeac3a592\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"7bf19ef5e1db8cee\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"1a9caa45b19d7cb2\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"4aa6b996cd3d3e15\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"1d8d2d28937e5eb4\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"0250d0196806d5b6\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"cc4acbe1559811c4\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"416fca8a00dad3f5\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"2d7b9aa8e0a1994d\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"41a6d9634cfe4f9f\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"b7a2728006934b74\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"604ac278aa164f2e\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"a9d4f85a865f6e73\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"8884d1395ab0ae54\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"d69b70999856112f\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"030fb46b65fb8d4d\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"ce33cc9ee8cacb18\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"23cc89e29d6c87f8\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"898e7a7937b192fc\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"b68b34a6132ac102\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"17e69548bc868a21\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"b7fac39f3ea208f8\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"e77999cb94f1d26d\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"4b3b53e7aba3290d\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"790b7e1ebf8f1c67\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"424814a788d8e888\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"c76139bfc0d035c1\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"8101f86386262930\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"d475db877f4f6816\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"d2a0e28ef01e6ee3\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"c573e4e0a98d5a28\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"d427037dfad8c14d\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"295eae6db832c069\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"03fb5838fc73c49a\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"de0215d5b024fd46\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"8f122999bd610080\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"f59efab5d97d60ce\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"8d0ea64f06d95b6b\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"bef919bdf2153866\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"7070de674c5a8b91\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"183bad2f71af7f46\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"b779752e014d496b\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"914806be290dcb37\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"15eca0821ef68571\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"ecd77326c4a8f8ea\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"9d14995b9dd42824\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"26675585f4598433\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"d0eafadee84834f7\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"55f0f0350ebaf1cc\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"6079f02afe51358b\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"3bb9c6dc61ab0183\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"0064184d3036e560\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"2b6900c754a1beac\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"34dd63eae216542b\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"6659d07b4306fdd9\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"79621ab1640f9f16\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"6ef6ff503a12db52\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"b0bd4f3c12ae43d7\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"c2b5e913b0f7ee4c\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"9659144730329fc7\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"6b1c6ed5116c710c\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"09276f97ad5546f4\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"8ee902802b155755\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"81dad0a0709671c1\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"96f56f81a48c93f0\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"092ccae420e612b4\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"3df21f3725da9ed5\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"1e6cc1b119f63f07\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"5472258acebc30ad\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"08f2d041e8e058d5\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"906e42b0db3835a8\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"e7eb7be160f78e00\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"55110ad058724f0b\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"1734a38af3182c66\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"89460ef08b6d12f3\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"1df86ff3eeb3fa20\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"46ae6c9050e4d951\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"540ba5d968642ced\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"a90f0ede3958af1b\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"928f68b53396e435\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"e4910b091516ff5a\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"3b1e9a38e4ff5444\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"75de467f5fdc3d32\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"261d4c7c9c7eccc1\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"7ba2a2de94c4aa0a\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"13afc4cdb3e450b9\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"aca003306e2164ed\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"7be3b1bc78434d40\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"ec189d4d051398da\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"7996e4c7a1c584e6\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"e661617ad19e5ac2\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"089d8ff2e8f45c99\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"01febfaf52c7fb67\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"322ca747bb5f6d6c\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"a129bd7e22b3667b\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"19b4ca66340ec5dd\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"ad66d76d66003939\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"0c739d3e498d8501\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"1376032d6d8f6a03\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"cc3969ad265af0a0\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"fe64a4ccf6d61203\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"2dbb4f12c05ef7c6\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"24978afa916679d3\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"7af2b30fb4f680dd\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"9a57f38828b5594a\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"e85f3cea6e541fa3\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"9624688d0c4d8c6a\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"e51c444cd555538d\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"398f6471c45bc00c\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"bd0a3e6b5ba24bd5\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"6838574b4ef64653\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"0421d7a8bc141e19\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"b31b4cb2c5e66fc1\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"8b9a3ad6c957ec1e\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"9fd626fc67e31826\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"b8682d3b33766ef4\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"9a120cdb3063b6ed\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"44136f71b2299e34\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"39c16dd2630bd194\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"f5d6355b14bf6246\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"5466e1d88c26b8ff\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"d79aff22e1cf4c57\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"78a009b9937b4c9f\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"829efb6ce96e4133\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"0a312c57ee0613b7\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"cd7dee15f99d51fc\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"c28ba4d541f18099\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"cefd49477f939c00\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"cfe6609652fa30a0\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"644fe5ea74d35939\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"523dfa209839b00c\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"c7597dbbb2e7ff61\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"4f4074da4d0bc044\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"5178d060a064f467\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"e367d53d35c850ff\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"3d0ada773dcb851f\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"23e6c5792bd8f78b\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"7eb93e88bc44b89a\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"c57aa4b71d4a4909\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"552d8d05c03645cb\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"c7d5cf21b35b5c53\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"d016eb78687a5bc5\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"5ba6b1150100ea61\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"e991324f48653a39\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"9bc8065753ebfe64\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"e90078251fc3a372\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"3585cc3832bb44ed\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"418fab919f256c8f\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"5b312849ef36df5e\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"50cbccef7054bd21\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"e60e1d80eaef8b32\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"7a1feec9f31c7149\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"e005fe58a5cd9048\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"52bf30eb3ebfdf61\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"3393034943c4f9ac\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"7fdc4676e4d5964d\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"b9eb78dd23f26a66\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"5c11d8cf2e88afc3\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"921032016ba3d18b\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"0d5eba37f9233a85\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"a6aa97ef023cd659\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"a42fe13910ea94a0\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"25016fa00524a092\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"16af588be985cf12\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"ed22bdee33bd6b8d\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"96ca03713048cbdc\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"05c7f509fcf5753e\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"42262de36dcc9f98\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"a11e102c6a32200f\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"1aef5a36fd6923b0\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"bd7454218134558f\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"c56c430682cf4aee\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"9b3ab96c4a62e646\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"a0a8f647c1d1d2a8\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"161de11fc6a9f3a4\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"82e04cebf5cc6057\",\"/knowledge-medium/src/plugins/geo/index.js\":\"e441f254fdcd5b69\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"86f88f3cef0807e4\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"898b9d32aaf63aab\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"e8e6ed4bc582e742\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"3591f1ec6abe989c\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"c5c5b3f64fdffea0\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"e0f7e6049880307b\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"b6821d4765ac3845\",\"/knowledge-medium/src/plugins/geo/query.js\":\"2102367dde4c1c7a\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"a935a992729fe9da\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"a9f4b2eebfd52bad\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"aabdb205e1418e59\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"96886c43950011cd\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"a77d6d9cf8930fe7\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"aacb4848bbf0d1c0\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"efdf247752d19000\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"c9a0a4e5b95bf87d\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"fa87638338d7fd88\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"f1d3a6b84cd70984\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"1f22ac56a0328cb3\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"7abbde2550c72cf8\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"3b2e49d52f27372d\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"ff23420e0f586be6\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"1dd7a33cb121ca30\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"bc1b6b6d54c9b227\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"1dbf5ea3f273803d\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"cb2e42c03f8bc1de\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"e553b950a6d89f2e\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"ff6cf736660214fc\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"33d8509c62d68aad\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"bcfaa33483d0a81e\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"9effa5a8f634de28\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"437f776a75e1317e\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"af2d5606a98d9ca5\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"a156e2ead33da425\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"2ea2e09908df80eb\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"a3493ded3c9e3feb\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"d04dfb037d1c1585\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"323048e77425403e\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"4328efa54e5a3308\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"3f56cf2996b3424f\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"bd4194dace1ad5a8\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"dfd00935e256b1a7\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"557d2c35ec01fca4\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"e863ad2b1897ed41\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"4a88f1b862dbf1aa\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"457e319cc82f44c7\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"45ba0bffca110214\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"14e06210282681f8\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"fa9d06515df5696b\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"5da574eb453774ba\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"455a2b37db9c087c\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"0e7aa27ffa2ff0be\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"c41acfb39fce1ce6\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"5dbfad67255a4c9b\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"9ff7ab8d8031762b\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"34d5eca58e3789a8\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"2d4abc70457cd494\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"b9e83f3d998c2033\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"b359e19bb4ec8174\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"4121c3e5c6262a4a\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"290482b0511ddf47\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"23927930d0e740b2\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"a0c695b23c7f0142\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"18510a3b61c516f5\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"03a1c0b2e57edd8a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"015af79a5abe95b7\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"f56fe7ca0117146a\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"18e8438916388582\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"b02b6d8e32b36e68\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"849bfa2ae75b2cf0\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"91ff9a72f7ece63c\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"6bdf34985b4d8572\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"448940a84dff6bec\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"d245fc48b3106fc0\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"5f545925a5d1612c\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"536e74c2b22f264f\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"53e92d6f43a5059e\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"7f8ee17b1241051e\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"1f582c99b85922fb\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"33ee10db2c8a9861\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"0958c9f7fd7a2225\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"5e3fc98bb129a174\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"594a0d1764ae28e4\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"546a763d393eb98c\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"6161dadb88d12468\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"bb9dad2525ab89cb\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"fc6902f2c1a389c5\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"486270b5eb1bddf2\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"3f3a10b2de12708e\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"3345a64936ece279\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"6004df12786440ad\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"333cc284cb61e533\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"6d587a9f48b8feda\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c4b9417d5a0e112b\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"a019898460f14162\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"46de97fade408e8c\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"07804facb96a3705\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"8831acf741726fa8\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"7dece6779b93aca7\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"003591a466003dbe\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"f11dbde8eba18552\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"3969abdcf5be3c51\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"565bf3568aea486c\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"fac2019361130fbc\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"a135bfca6b773a5d\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"c0ecc38104c3822c\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"9340757b499fafd9\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"5ee62916f37584d5\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"d38ca626f12a7076\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"aff3d03397cf4af3\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"54a05f44836dc5b2\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"2d959ad7c23321f6\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"431b7fc17f377f5a\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"0b7588f87d2ac9cd\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"0a68f0e1fed29155\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"ac126045461bc0b9\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"8749ec228585674e\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"451b7add0ebdcdcb\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"ca69d7d2104dd62d\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"465cd1942e5b054d\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"14f9d260a662165c\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"98b306c23af64f8f\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"1378307351406eb8\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"3cecf5ae4aec8269\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"619e35a287df08e5\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"ec0fa554b097c69e\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"0c69a5b39b5d18ac\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"a2033aab605e4399\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"fdc1504c5896d9a0\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"b480a8f85b425324\",\"/knowledge-medium/src/plugins/recents/index.js\":\"0e4a15d3b1aebe6c\",\"/knowledge-medium/src/plugins/recents/target.js\":\"61d5c2a5ff67291d\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"5724a0923a6b49ad\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"787ce22ad6cd0562\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"350384925e629450\",\"/knowledge-medium/src/plugins/references/index.js\":\"faf2a011d47a7990\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"327b35dbb470bd78\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"688011cd3bce3510\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"bdbef39fdd8aa180\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"bef9b90e005ebc89\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"1e35f1b7392e707a\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"8c136dc8275dc7b6\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"e363344cd7a7449e\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"88a60893c96c1db0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"a7428f7b808badb2\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"98cbd6d4434566ce\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"bc5d95bac8f2f454\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"a7ca3792f740bc83\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"ae06f2ff26d68eb0\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"08bedfbe4a33b243\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"9a6ed6e687190efb\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"13bba7bf68c57403\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"846ac6ced6dc5437\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"eba2643e625d6c68\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"2076e1e3aab91b65\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"15068a74c93375dc\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"431fec3d264e8fab\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"0a5315d93cc8206b\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"780dc30154db9e76\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"7d7f8b2cbe2d6db3\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"2459c73389788f99\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"04ac7de1ae448550\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"283e7c9b91251ca8\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"4fa1a0638cfc780e\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"9dfa3a028a0d161c\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"9b6a03420d6b7e80\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"0b144a2968681c64\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"7e143e3c80a140f3\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"b9533084160ca08d\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"0c5112c7f28a2040\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"2e65266e808fade3\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"4d372be856a19e4a\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"c652653dc5737e38\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"4d42b87c85c012e4\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"c7ff8715b589a187\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"28c3d35706e34889\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"11c055e75939a69b\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"076c1373724d8fae\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"9018759bc7fb94b0\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"4a1569ebe536dbfb\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"de1da7f5875f46e2\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"c8e6cda213e2f73a\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"666f393e3d4b2142\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"01c9a30cb1b2cbae\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"0604687c4d37bdd9\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"4a7b731c567ec040\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"511ca052148e7e1a\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"22645056f134f17d\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"ac443caa2a66d109\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"16f149b98f58cc47\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"2f669aa2efce0c33\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"1d6f80729684d033\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"d30156559e19c2af\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"e3ff563833068752\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"f00f9828767d6539\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"4b1be45679edd212\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"31bb29c4551fffaf\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"857aa89962c7de99\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"7b77143a3e157aef\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"cb82d36c5fd4810b\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"2372d6283d373796\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"27b673665d5640ac\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"6e96880f3d5a85e7\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"14fb0379e6887ca4\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"8217566a7df8dbc3\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"03dcbb9ea51522f7\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"4748d4a40b12f17c\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"4445b087e7463476\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"ff3bf4bea3edc4b6\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"8dec53ade7ad1dc5\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"b065cc32993c0c4b\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"955afea7739c6da7\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"5e22a2c493d2b75e\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"cb51488a3abf294c\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"4529157c267a1dfe\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"265b54ac8588cd2b\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"1aeb21875168d161\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"c25ad5976706c0eb\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"b252d592f12ada2c\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"5dcce404a02d013c\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"215d938d477cf63a\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"a4f442e8358fe1d2\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"b6fe325d95238b3d\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"8279769b5728576c\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"5e65ef271a6d8df0\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"26a33f1076c95026\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"f7d11f2332f0c8af\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"8960be33996612e8\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"491acba834fde306\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"40720ff973c1b16f\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"3f19581269a8a1fa\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"5238ab727bb1d874\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"46d0dc8b05e71fa6\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"b071094ec13e9146\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"9ea006d509e0b640\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"9521c2d53690c4fa\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"ed3afa322af18acd\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"dcb1d5d1d49b9b3d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"886655c7bc5dc003\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"11dcf00054ae7861\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"c3e6bfab5cf7d883\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"6576390a27579046\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"fb84ed37a37581d7\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"d470c1f1bce69d49\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"ccd84a7b7d4133cb\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"92b70a1fd1ad17cf\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"f429c6d764af143f\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"569761de281ed2f5\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"12e56203d4325498\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"2d93ac95d4b437a5\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"7b175ea518c01561\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"b1c667af5e6335cf\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"617b2253e69545b2\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"beadf66ab4e64722\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"d633506c8a8b5fe7\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"f80212f7b695cc6e\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"98551bcbe330dc6f\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"0009df4d7cc8a032\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"c38ae9473a9e2e34\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"b552239df79172b3\",\"/knowledge-medium/src/plugins/tables/index.js\":\"dea12dcd2f5c3c19\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"5eaad82584d05225\",\"/knowledge-medium/src/plugins/tables/model.js\":\"abaf70e5abdf72c0\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"3e612e62e1d8e58a\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"628b9fb4be33d69c\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"d9414d6dc39cd4a9\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"44be84aeddec65df\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"df405777fb526cce\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"33bacca10f58c288\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"d9736b08400c3710\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"2e1b505d34e6b3da\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"defd9ec544a9de62\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"05a64b91c8976da1\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"f7dc0bea8cd59b70\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"ddcbe35ecac56cc1\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"bf77364afec44cb1\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"fd10a5da48bcae5d\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"7d36b15dc6f26646\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"60ac18cb7297db3a\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"09e7a6e0779a0aa7\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"335a38602dd502b8\",\"/knowledge-medium/src/plugins/todo/index.js\":\"50c1771fb399b0d4\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"a3a58a34d7052764\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"322400febe37f886\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"125fcc2abf1ac336\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"5b50449918b2b425\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"268ee4a5aaadf7b0\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"a21946e94e80c9a5\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"464de6cb6377182f\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"e71650057ad23c22\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"c2a4c341857ba5ca\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"90275b90337e28fd\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"7f8d95c99bc88c38\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"4f7a198c3daca6d9\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"a00df236d555c901\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"994cc6098caafdd4\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"ac04283eeec72d6f\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"9d518ee429d0bf0a\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"a6925e374c77849a\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"fee46afc291da133\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"b52f4ea1e06ad5ad\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"3415b2d169274eb3\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"93fc4efe37af2ba9\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"65612d5d7ccc013b\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"eba7a3c30583d4fe\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"7a1d37a0c432b29f\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"58a77f78ba901ef9\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"9eba46928f458040\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"ca4941c048b6520d\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"8fe5d26dda52179f\",\"/knowledge-medium/src/registerServiceWorker.js\":\"a377e5c457e650a0\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"5f88d88ade3a623a\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"53d69e7667fd7e7f\",\"/knowledge-medium/src/services/authStorage.js\":\"7065cbcd745ac48e\",\"/knowledge-medium/src/services/powersync.js\":\"5a1f7fd3bea4bf6e\",\"/knowledge-medium/src/services/supabase.js\":\"8feeb12fd5ab97ed\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"c1d13ba831f7adf4\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"9b9b19e6addd5ebd\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"b002d73d97c2a596\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"9158f9db1950ce41\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"2a6f264419f37ff2\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"4c83ce3a40f9d390\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"4ef349de59f8481f\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"2ccb70d9d2fea2f9\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"3d27e22be03da180\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"ba785c2474d86a42\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"673fcdb1430aa1ac\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"fd25b039ecc32702\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"7a494942607ba63b\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"123d9a0d3727f7b3\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"d7e5a28cebfede84\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"e167b3823875ca4d\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"ebe496ae87bd5f05\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"71415388d47c228d\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"58855c44e543ec70\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"437dcc5c1fda466c\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"91e1bdcb0c6ed664\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"5e83d5408ba0fd69\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"02ae2a2c0456515e\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"06afa8ebdd72b287\",\"/knowledge-medium/src/shortcuts/types.js\":\"20f0f23be97f2a31\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"acbb152656d5ce19\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"7ba616182e519375\",\"/knowledge-medium/src/shortcuts/utils.js\":\"8fd1a1f81efc35f4\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"7ba512853c82c713\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"3ee759a4555f6267\",\"/knowledge-medium/src/sync/byteTransform.js\":\"436a715b83712e53\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"087dba6dbaddd280\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"f6dd21f992d4c1a8\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"0c677754fcb90af0\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"8a6d57919a06d4ff\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"91705da8091109ea\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"64155805f24973aa\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"dedb3d74d39a0f6d\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"e4b75cd118b56bd7\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"49f0687339903da8\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"2b063af6f09aaad9\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"4090a1bc0dd32692\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"38e29d36522b589e\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"60cdb5ecd459f180\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b035a5e3b18762c3\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"33180e3e58018edc\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"1e81ccf199c52cc8\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"908b9d2872204418\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"3025d8261e7d4b5e\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"26692e34962cc796\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"890d05f9738befb4\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"740b95d744d4aaf4\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"9c23f431698f4e01\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"ccd4dc8d181e55df\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"bea593fd03543216\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"365e6f0cd89ceed9\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"6ddc7186d4d597be\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"9bb0d6bc346ee3f7\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"9b65334c14271d8c\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"0b23545df5137c16\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"9fa189eddc2326ec\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"c67307f22a04ce68\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"954e95abbb6a9cae\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"12057a279ad8d40d\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"2f44bb4c69195f7e\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"1bcb9cb46e1abab9\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"75b1575503e85e5c\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"6154e34cc84f5294\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"625323a304f7511a\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"a13b4731e0a35ff3\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"949a332db40f8264\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"7a009f87e11ec124\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"161d030cce9ada76\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"b2d4e5b6a7deee59\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"96981f53eb6499cd\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"4aa06041c145c3ca\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"fe6c6719dda5abfa\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"3caa0961d7f8995f\",\"/knowledge-medium/src/sync/transform.js\":\"0303c27f4635f04d\",\"/knowledge-medium/src/themeBootDefaults.js\":\"aea202e6586016d2\",\"/knowledge-medium/src/types.js\":\"c2f0cf0f5e4496fd\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"cab9c78174d90f05\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"f5ad14d50b03a7f8\",\"/knowledge-medium/src/utils/array.js\":\"e37dc4e8d3e030c5\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"ae7185b50370f5e6\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"78ebda93bc731a54\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"b42a96d1366b89f7\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"114703f0d57d0691\",\"/knowledge-medium/src/utils/callbackSet.js\":\"1c503af729e79849\",\"/knowledge-medium/src/utils/clientId.js\":\"71813f832ec7e7d5\",\"/knowledge-medium/src/utils/codemirror.js\":\"82c74f4aa2115e04\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"e5befa76bf1c3e81\",\"/knowledge-medium/src/utils/copy.js\":\"e612a3a501b78f4e\",\"/knowledge-medium/src/utils/dailyPage.js\":\"2e7e6ba2b7af4fcf\",\"/knowledge-medium/src/utils/dbForensics.js\":\"6d7242116fa7ee78\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"427b055dfc4f4443\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"015db90cf99e89b1\",\"/knowledge-medium/src/utils/dialogs.js\":\"96e7b8a6d68a9796\",\"/knowledge-medium/src/utils/dom.js\":\"cef33ae35457da5d\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"6953d0f6953cb687\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"f39793d11d35676a\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"d27690ef30505a31\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"e074140cec84f617\",\"/knowledge-medium/src/utils/flipSlide.js\":\"17e69d2e303976f4\",\"/knowledge-medium/src/utils/fnv1a.js\":\"d5fb24aaed230a03\",\"/knowledge-medium/src/utils/formatBytes.js\":\"90245be43ca35a75\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"21b9e5946c2e90f9\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"c0e47c454901635a\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"33e62d60a7bb4e33\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"f50a06ca808e8ed0\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"bc54a990d0d7c7d4\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"4f793c04b73e984b\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"7c96e7420c307ff8\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"87c133f2c0d6dba4\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"738045dad7f57b60\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"5202e3d7b2bcdfe3\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"2ad7404ecd3fff1d\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"00e5c4baa609a646\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"4cbc8e467b4f254b\",\"/knowledge-medium/src/utils/markdownParser.js\":\"5953e04494195d8d\",\"/knowledge-medium/src/utils/memoize.js\":\"e7e68bdb470832a3\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"f99798df60abf4fa\",\"/knowledge-medium/src/utils/nameList.js\":\"d97790238697a9f8\",\"/knowledge-medium/src/utils/navigation.js\":\"413e8d472abfe979\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"59a7a9084eb77df7\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"e93f1d2124e6a540\",\"/knowledge-medium/src/utils/panelClearance.js\":\"b3ee49bb5aeb1086\",\"/knowledge-medium/src/utils/panelHistory.js\":\"dbb64f4f4df04743\",\"/knowledge-medium/src/utils/panelLanes.js\":\"a8b262b39a0b5224\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"5e77e3502b5d8dd5\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"5aa6bfa8d427c293\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"4b5029377aca2cab\",\"/knowledge-medium/src/utils/platform.js\":\"f0cd451343b97eb2\",\"/knowledge-medium/src/utils/pluralize.js\":\"453376e113fd7c93\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"2b5ab3503ccbcc02\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"6c5751ac3e30854e\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"e4115e8590d7c0d2\",\"/knowledge-medium/src/utils/react.js\":\"8b0b53b0d386fdba\",\"/knowledge-medium/src/utils/relativeDate.js\":\"8a212d9a5d0da90d\",\"/knowledge-medium/src/utils/relativeTime.js\":\"2bf51df139eebbf9\",\"/knowledge-medium/src/utils/renderScope.js\":\"85c3b0636eeddd15\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"17abf28bc649811e\",\"/knowledge-medium/src/utils/routing.js\":\"7befb8cd44b493f7\",\"/knowledge-medium/src/utils/safeMode.js\":\"be03c88adea90602\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"5737630e5cabe5fe\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"e40b090ac14f86c1\",\"/knowledge-medium/src/utils/selection.js\":\"09c28150d26e8a5a\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"b9c4d8f573278d4c\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"85a78ce509ca44c0\",\"/knowledge-medium/src/utils/state.js\":\"df84ef7a2e27449f\",\"/knowledge-medium/src/utils/string.js\":\"909a51e7f5434abf\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"f2bf300d1db92c6c\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8223b0b1520817d3\",\"/knowledge-medium/src/utils/toast.js\":\"89371ff452dafa17\",\"/knowledge-medium/src/utils/toggleStore.js\":\"fa0242f927cc3be4\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"40e637c18ce5a93b\",\"/knowledge-medium/src/utils/userActivity.js\":\"3396deac15c5bbb3\",\"/knowledge-medium/src/utils/viewTransition.js\":\"35869f42a1f067c0\",\"/knowledge-medium/src/utils/viewport.js\":\"f87ddc06f8170db9\",\"/knowledge-medium/src/utils/webLock.js\":\"f1de9c157080678e\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"49151240c758ece5\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"c21cc2d719fe3a78\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"67cd0b9211153efa\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"b9c8c8ca55e8eb9a\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"cb73f5ba66d74c7b\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"e1d123527b8b6385\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"a545be7405a0eeda\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"e4c22e217d9175f2\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"2fd755dd17d33bf8\",\"/knowledge-medium/src/vendor/react-dom.js\":\"f5558fcedca37fbb\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"d3555f8f9b1489a9\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"cb89b70badd29ad3\",\"/knowledge-medium/src/vendor/react.js\":\"a1dde2a98735b082\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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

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
		buildId: "0330bddda28f-e883f77d",
		scopeURL: new URL(self.registration.scope),
		keepGenerations: 3,
		staleScopeMs: 12096e5,
		touchIntervalMs: 864e5,
		precacheShell: JSON.parse("{\"/knowledge-medium/\":\"098bc780397ad947\",\"/knowledge-medium/index.html\":\"098bc780397ad947\",\"/knowledge-medium/manifest.webmanifest\":\"6cf376e0df578d93\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\"}"),
		precacheAssets: JSON.parse("{\"/knowledge-medium/app.css\":\"f77b3f2a51f72b24\",\"/knowledge-medium/assets/FacadeVFS-CxezJz7X.js\":\"a56376994752d4bf\",\"/knowledge-medium/assets/OPFSCoopSyncVFS-CGPSjcnB.js\":\"c3d60af7ca28038d\",\"/knowledge-medium/assets/OPFSWriteAheadVFS-o-TwBRwa.js\":\"c34c8c3eab3e385f\",\"/knowledge-medium/assets/wa-sqlite-CePoIZt_.wasm\":\"d56db36a8dd12f89\",\"/knowledge-medium/assets/wa-sqlite-Dmv9A4I0.js\":\"1e7b2a483c83ed83\",\"/knowledge-medium/assets/wa-sqlite-async-B3FiUnt1.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/assets/wa-sqlite-async-BxoBvBaw.js\":\"df5c0cb1c6bef7d9\",\"/knowledge-medium/assets/worker-BXIW-vQs.js\":\"e8fe1d1f3d9c2752\",\"/knowledge-medium/assets/writeAheadVfsProbe.worker-DiamHwwd.js\":\"861e180c9be3004d\",\"/knowledge-medium/chunks/app-qCi6hOrl.js\":\"ce32da1398d24b4a\",\"/knowledge-medium/chunks/rolldown-runtime-CGguqr29.js\":\"31c425d0043d1787\",\"/knowledge-medium/index.js\":\"4872f6d75fc8f23a\"}"),
		precacheRestAssets: JSON.parse("{\"/knowledge-medium/apple-touch-icon.png\":\"eebd8c5acbd6f04f\",\"/knowledge-medium/assets/AccessHandlePoolVFS-Cu23OcU_.js\":\"0acc3f23cbf0dc74\",\"/knowledge-medium/assets/IDBBatchAtomicVFS-D_uZEK72.js\":\"9726bf67d0976264\",\"/knowledge-medium/assets/MemoryVFS-o_KMaY0x.js\":\"6a091db84d21ebde\",\"/knowledge-medium/assets/SimpleOpfsFileSystem-C3M6RAeQ.js\":\"96bc4cc498b3f4b7\",\"/knowledge-medium/assets/mc-wa-sqlite-C0R-jig9.js\":\"aff14a48a7cf969d\",\"/knowledge-medium/assets/mc-wa-sqlite-Cq3AePIW.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/assets/mc-wa-sqlite-async-DJrTDa-X.js\":\"752863d6da18b8e3\",\"/knowledge-medium/assets/mc-wa-sqlite-async-aRcIGeKj.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/assets/websockets-Akt6VS4v.js\":\"99436617e55d4554\",\"/knowledge-medium/chunks/AccessHandlePoolVFS-D8JbwIpY.js\":\"df02b925b7fc6cbf\",\"/knowledge-medium/chunks/FacadeVFS-D7vfLQn2.js\":\"e64efbb455e42d75\",\"/knowledge-medium/chunks/IDBBatchAtomicVFS-D5eRBR89.js\":\"44e25f550fa8d999\",\"/knowledge-medium/chunks/MemoryVFS-d1m13IWv.js\":\"5c138124df29da4e\",\"/knowledge-medium/chunks/OPFSCoopSyncVFS-P0R0i5LO.js\":\"b564898239fadb2e\",\"/knowledge-medium/chunks/OPFSWriteAheadVFS-Yxp0Qv-3.js\":\"a64ac0f493a3e6c9\",\"/knowledge-medium/chunks/Preview-CYlRdYFi.js\":\"a9f4ad6a3cf64701\",\"/knowledge-medium/chunks/SimpleOpfsFileSystem-7doQZI54.js\":\"778edcc77075d4a5\",\"/knowledge-medium/chunks/babel-CFVFcW16.js\":\"225e856fca95a0bf\",\"/knowledge-medium/chunks/card-BAVZreEB.js\":\"8ce0aada1eb0936c\",\"/knowledge-medium/chunks/dash.all.min-B-KRAusA.js\":\"6015bb7eebe44e9f\",\"/knowledge-medium/chunks/dist-BXnOg-xD.js\":\"9885f05c52721438\",\"/knowledge-medium/chunks/dist-CPK7_b9D.js\":\"baff032f3e53f432\",\"/knowledge-medium/chunks/dist-Dxy-KMmI.js\":\"05c957b1f2a48421\",\"/knowledge-medium/chunks/freezeExtensionImports-BFx8JOzv.js\":\"b8a27d67c3988a7a\",\"/knowledge-medium/chunks/hls-KaF2cqEO.js\":\"f20abc7a67c1db16\",\"/knowledge-medium/chunks/lib-BJSaYg1H.js\":\"f2ad185e39697a0b\",\"/knowledge-medium/chunks/mc-wa-sqlite-DllL2MOW.js\":\"2de9e480af6d18f5\",\"/knowledge-medium/chunks/mc-wa-sqlite-async-DuuHju3z.js\":\"40c68c6f045c6aa2\",\"/knowledge-medium/chunks/react-BRygyYYe.js\":\"e2ee8e17122d7828\",\"/knowledge-medium/chunks/react-BmXKzWn6.js\":\"8fe16df7589c63e2\",\"/knowledge-medium/chunks/react-Br_AVYWt.js\":\"0f22f14d74343575\",\"/knowledge-medium/chunks/react-D1y80fxl.js\":\"5138485120f2437b\",\"/knowledge-medium/chunks/react-DKgwvZHd.js\":\"41db08b894f9605b\",\"/knowledge-medium/chunks/react-DjqNMqT3.js\":\"78393851a987871d\",\"/knowledge-medium/chunks/react-Svup563a.js\":\"ac37216a991f7ef3\",\"/knowledge-medium/chunks/react-dUx8bTMJ.js\":\"8225ef09a7857bdd\",\"/knowledge-medium/chunks/react-dom-server-legacy.browser.production-BUo9lC0U.js\":\"8e003a88aeef825e\",\"/knowledge-medium/chunks/react-dom-server.browser.production-cyeLUAdT.js\":\"f68386fe298c1afd\",\"/knowledge-medium/chunks/react-dom-server.edge.production-BdmrSyng.js\":\"d61e27681480b27c\",\"/knowledge-medium/chunks/server.browser-CoHYKn5j.js\":\"da6c11d51422912c\",\"/knowledge-medium/chunks/textarea-DfQlrePu.js\":\"1f74463cdde1b536\",\"/knowledge-medium/chunks/ui-BUZqwqIk.js\":\"fb08715ea2026771\",\"/knowledge-medium/chunks/wa-sqlite-C1aBHlsW.js\":\"b12e7547dde5a9f6\",\"/knowledge-medium/chunks/wa-sqlite-async-DrHBoMpw.js\":\"a81205bf757f64ac\",\"/knowledge-medium/chunks/websockets-DoiFaUfi.js\":\"acea1bc37061aaf9\",\"/knowledge-medium/extension-utilities.css\":\"d10f555660a608a5\",\"/knowledge-medium/icon-192.png\":\"6f9c6d6b134e693b\",\"/knowledge-medium/icon-512.png\":\"5516a13d266c177a\",\"/knowledge-medium/icon-maskable.png\":\"8ee6b72637c58561\",\"/knowledge-medium/icon-maskable.svg\":\"860193ed68db0ad9\",\"/knowledge-medium/icon.svg\":\"e28a19b80fa1b856\",\"/knowledge-medium/mc-wa-sqlite-async.wasm\":\"4ff4be8698f346f5\",\"/knowledge-medium/mc-wa-sqlite.wasm\":\"dbd218c20b7fcbb5\",\"/knowledge-medium/src/App.js\":\"944519901a2569c2\",\"/knowledge-medium/src/appUpdate.js\":\"8f049519c5e682bd\",\"/knowledge-medium/src/appVersion.js\":\"a244dad39b69517e\",\"/knowledge-medium/src/bootstrap/initialLayout.js\":\"a741f712699b0ed1\",\"/knowledge-medium/src/bootstrap/openWorkspaceData.js\":\"9507b14e4070ecae\",\"/knowledge-medium/src/bootstrap/resolveWorkspace.js\":\"3177575f00472279\",\"/knowledge-medium/src/bootstrap/workspaceBootstrap.js\":\"f2bd0e4404405a20\",\"/knowledge-medium/src/components/BlockComponent.js\":\"839d6eb32bef75c7\",\"/knowledge-medium/src/components/BlockCrumbs.js\":\"5d3bacc54094304d\",\"/knowledge-medium/src/components/BlockEditor.js\":\"0f8e453a192eacbd\",\"/knowledge-medium/src/components/BlockLoadingPlaceholder.js\":\"3e04049f203a17a5\",\"/knowledge-medium/src/components/BlockProperties.js\":\"b680f769cb9e5099\",\"/knowledge-medium/src/components/BlockSearchPicker.js\":\"f64c8e4f72c33b9d\",\"/knowledge-medium/src/components/ConfirmBulkDeleteDialog.js\":\"227d913da31ece57\",\"/knowledge-medium/src/components/ConsentDialog.js\":\"c0be73fd2d1f6e94\",\"/knowledge-medium/src/components/DividerHandle.js\":\"d843ad3e9cc2ee25\",\"/knowledge-medium/src/components/DraftEditor.js\":\"31fbb99953136608\",\"/knowledge-medium/src/components/GutterPill.js\":\"beab40e64f9677b9\",\"/knowledge-medium/src/components/Header.js\":\"eadab72a9b9323bc\",\"/knowledge-medium/src/components/LazyBlockComponent.js\":\"90078524b40cc071\",\"/knowledge-medium/src/components/Login.js\":\"e1cfb195b52ccb6f\",\"/knowledge-medium/src/components/SourceReview.js\":\"0fa23cf0b6f7c395\",\"/knowledge-medium/src/components/ZoomableSurface.js\":\"3bad3c4e6e7094a4\",\"/knowledge-medium/src/components/editModeKeepalive.js\":\"c953da3b633e687d\",\"/knowledge-medium/src/components/hiddenCharacters.js\":\"3664229eec959bd1\",\"/knowledge-medium/src/components/propertyDisplay/PropertyDisplayScope.js\":\"ed3e969a07d65415\",\"/knowledge-medium/src/components/propertyEditors/EnumOptionsConfigEditor.js\":\"be401560d2d691ce\",\"/knowledge-medium/src/components/propertyEditors/RefPropertyEditor.js\":\"77c037242173b6cc\",\"/knowledge-medium/src/components/propertyEditors/RefTargetTypePicker.js\":\"797990440386341f\",\"/knowledge-medium/src/components/propertyEditors/SelectPropertyEditor.js\":\"393971048d5e7ef0\",\"/knowledge-medium/src/components/propertyEditors/TypesPropertyEditor.js\":\"07d446f7cd009817\",\"/knowledge-medium/src/components/propertyEditors/defaults.js\":\"cf48d881406056b0\",\"/knowledge-medium/src/components/propertyEditors/kernelValuePresets.js\":\"94a19fae7fc27ad4\",\"/knowledge-medium/src/components/propertyEditors/selectablePresets.js\":\"c68ea5437827b7ae\",\"/knowledge-medium/src/components/propertyEditors/typesPropertyUi.js\":\"c6833743ce32ae9f\",\"/knowledge-medium/src/components/propertyPanel/AddPropertyForm.js\":\"68dea6e424d932e4\",\"/knowledge-medium/src/components/propertyPanel/PropertyPicker.js\":\"0e541b3cafbd20ed\",\"/knowledge-medium/src/components/propertyPanel/PropertyRow.js\":\"f050b7e7e593871f\",\"/knowledge-medium/src/components/propertyPanel/Rows.js\":\"1d3d154f68939a58\",\"/knowledge-medium/src/components/propertyPanel/actions.js\":\"ce11ba4ef7935b2a\",\"/knowledge-medium/src/components/propertyPanel/declarationOnly.js\":\"2c67c63cd98c3d91\",\"/knowledge-medium/src/components/propertyPanel/layout.js\":\"3ccc013fe6426962\",\"/knowledge-medium/src/components/propertyPanel/model.js\":\"d6199b9bad40dfed\",\"/knowledge-medium/src/components/propertyPanel/shapeUi.js\":\"022ac98638432a0b\",\"/knowledge-medium/src/components/propertyPanel/shapes.js\":\"0379f20d8d59e4ba\",\"/knowledge-medium/src/components/propertyPanel/usePropertyEditingActivation.js\":\"208236030f51d4eb\",\"/knowledge-medium/src/components/propertyPanel/visibility.js\":\"2f1590a330e562f8\",\"/knowledge-medium/src/components/propertyPanelSections.js\":\"f3d6f20501d4be9e\",\"/knowledge-medium/src/components/references/BlockEmbed.js\":\"f3e7cfd04e1b2603\",\"/knowledge-medium/src/components/references/BlockLink.js\":\"5dae63e5ba133baa\",\"/knowledge-medium/src/components/references/BlockRef.js\":\"c7c6689151e177d0\",\"/knowledge-medium/src/components/references/CompactReferenceLink.js\":\"0687e2e82b9d0fe5\",\"/knowledge-medium/src/components/references/ReferenceLink.js\":\"f4d54546f4a84261\",\"/knowledge-medium/src/components/references/cycleGuard.js\":\"c2deb93968612d35\",\"/knowledge-medium/src/components/references/cycleGuardContext.js\":\"77b8e43ac7cf8eb2\",\"/knowledge-medium/src/components/references/linkInteraction.js\":\"048edf4e01ef514c\",\"/knowledge-medium/src/components/references/referenceLayout.js\":\"85ac78d8b5294e9e\",\"/knowledge-medium/src/components/references/useBlockRefAncestors.js\":\"3706c268c33d1745\",\"/knowledge-medium/src/components/renderer/BlockGutter.js\":\"23410a64a67ec598\",\"/knowledge-medium/src/components/renderer/BlockInfoDialog.js\":\"e27bea742bd6e030\",\"/knowledge-medium/src/components/renderer/BlockReadText.js\":\"eca4e0855644b5e1\",\"/knowledge-medium/src/components/renderer/BlockTypeBlockRenderer.js\":\"a2785ca2cbacb855\",\"/knowledge-medium/src/components/renderer/BulletHoverCard.js\":\"5b92baf4cee6d539\",\"/knowledge-medium/src/components/renderer/CodeMirrorContentRenderer.js\":\"3c8ebfddff4b6b58\",\"/knowledge-medium/src/components/renderer/CodeMirrorExtensionBlockRenderer.js\":\"298625e7798a55d1\",\"/knowledge-medium/src/components/renderer/ColumnResizeHandles.js\":\"57f1189a4ede5166\",\"/knowledge-medium/src/components/renderer/ConfirmDefinitionChangeDialog.js\":\"d1935da396dfd5e8\",\"/knowledge-medium/src/components/renderer/DefaultBlockRenderer.js\":\"44b13276fa8384b8\",\"/knowledge-medium/src/components/renderer/LayoutRenderer.js\":\"5a6e8f8b842f42a6\",\"/knowledge-medium/src/components/renderer/MarkdownContentRenderer.js\":\"e8c7e01844d4063f\",\"/knowledge-medium/src/components/renderer/MissingDataRenderer.js\":\"3ad810203c1fb9b2\",\"/knowledge-medium/src/components/renderer/PanelRenderer.js\":\"d9be183be8a81e0e\",\"/knowledge-medium/src/components/renderer/PropertySchemaBlockRenderer.js\":\"28c6f40fff52f833\",\"/knowledge-medium/src/components/renderer/TopLevelRenderer.js\":\"3e887a7f2ad4236b\",\"/knowledge-medium/src/components/renderer/blockGutterMode.js\":\"b93daac2c8d2066f\",\"/knowledge-medium/src/components/renderer/blockTitleText.js\":\"ed62f1896350b965\",\"/knowledge-medium/src/components/renderer/layoutRootContext.js\":\"140a42c6073743d9\",\"/knowledge-medium/src/components/typeChip/TypeChip.js\":\"73736a4499e3a31a\",\"/knowledge-medium/src/components/typeChip/chipStyle.js\":\"81612e8cfbd80c4f\",\"/knowledge-medium/src/components/ui/anchored-floating.js\":\"a59e5ef594e4aa3b\",\"/knowledge-medium/src/components/ui/button.js\":\"1534ef38888d777e\",\"/knowledge-medium/src/components/ui/card.js\":\"98f1be951a0b0056\",\"/knowledge-medium/src/components/ui/checkbox.js\":\"dec7cb79c7017cd8\",\"/knowledge-medium/src/components/ui/collapsible.js\":\"403d9ca6fe049d47\",\"/knowledge-medium/src/components/ui/command.js\":\"537a475abeaaa229\",\"/knowledge-medium/src/components/ui/context-menu.js\":\"f7bb87fbefdfacfa\",\"/knowledge-medium/src/components/ui/dialog.js\":\"fa0ebe3a6ad48bfd\",\"/knowledge-medium/src/components/ui/dropdown-menu.js\":\"0d68c420d31dd68a\",\"/knowledge-medium/src/components/ui/floating-listbox.js\":\"c5b813e5f6e247dd\",\"/knowledge-medium/src/components/ui/index.js\":\"37d164922570be41\",\"/knowledge-medium/src/components/ui/input.js\":\"8b71d75527f60c54\",\"/knowledge-medium/src/components/ui/kbd.js\":\"5644e124642a81d1\",\"/knowledge-medium/src/components/ui/label.js\":\"f4531f1bddbb00f3\",\"/knowledge-medium/src/components/ui/textarea.js\":\"395e94ea7f119d48\",\"/knowledge-medium/src/components/useEditModeYieldKeepalive.js\":\"0fe3ff389a2580bc\",\"/knowledge-medium/src/components/util/BootFallback.js\":\"74b423f2e0c2bd84\",\"/knowledge-medium/src/components/util/FocusedRowLazyMount.js\":\"c65cb83019c5c3cf\",\"/knowledge-medium/src/components/util/LazyViewportMount.js\":\"8b2d82be87ebccb4\",\"/knowledge-medium/src/components/util/LocalDbCorruptionFallback.js\":\"92e165438fa3ad5a\",\"/knowledge-medium/src/components/util/error.js\":\"290839b7d3bbe186\",\"/knowledge-medium/src/components/util/lazyMountRegistry.js\":\"973c9ce58d8929e0\",\"/knowledge-medium/src/components/util/suspense.js\":\"daf057778157daee\",\"/knowledge-medium/src/components/workspace/CreateWorkspaceDialog.js\":\"a6232336b42cbdd8\",\"/knowledge-medium/src/components/workspace/PendingInvitations.js\":\"df5115e74af82566\",\"/knowledge-medium/src/components/workspace/SyncProgress.js\":\"9b128bd3a808d9c0\",\"/knowledge-medium/src/components/workspace/UnlockProgress.js\":\"a7c6ade7587d9ce7\",\"/knowledge-medium/src/components/workspace/WorkspaceKeyGate.js\":\"2fa290ca80a958a3\",\"/knowledge-medium/src/components/workspace/WorkspaceSettingsDialog.js\":\"f6834ae1165ecd28\",\"/knowledge-medium/src/components/workspace/WorkspaceSwitcher.js\":\"02acd5b2cee0203c\",\"/knowledge-medium/src/components/workspace/WorkspaceSyncGate.js\":\"e9157385899f73c2\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlow.js\":\"528ea3e809cf8042\",\"/knowledge-medium/src/components/workspace/conversion/ConversionFlowHost.js\":\"281122f94b111d5b\",\"/knowledge-medium/src/components/workspace/conversion/EncryptionSection.js\":\"ab96f0799d8cd7a6\",\"/knowledge-medium/src/components/workspace/conversion/attachmentPrompts.js\":\"5f897d496182664b\",\"/knowledge-medium/src/components/workspace/conversion/bundleFolderPrompts.js\":\"9d37bb60f0e3f844\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowDeps.js\":\"89357e0e2186e8cb\",\"/knowledge-medium/src/components/workspace/conversion/conversionFlowStore.js\":\"7145840b85af9ff1\",\"/knowledge-medium/src/components/workspace/conversion/flowUi.js\":\"ffdb78bbfdca0a31\",\"/knowledge-medium/src/components/workspace/conversion/useConversionRun.js\":\"dfe849320f028bdb\",\"/knowledge-medium/src/components/workspace/keyUi.js\":\"fd2d5328e504ddad\",\"/knowledge-medium/src/components/workspace/useCloseOnKeyLoss.js\":\"b921e39c229de62e\",\"/knowledge-medium/src/components/workspace/useCloseOnServerE2ee.js\":\"0b098587c36b37df\",\"/knowledge-medium/src/components/workspace/workspaceUnlocked.js\":\"3a533eb857ec729e\",\"/knowledge-medium/src/context/backgroundSubtree.js\":\"da42ba222bbf1bda\",\"/knowledge-medium/src/context/block.js\":\"386e0849f88bbafc\",\"/knowledge-medium/src/context/layoutWsContext.js\":\"0f233587ced1f18b\",\"/knowledge-medium/src/context/propertyDisplay.js\":\"8bb5c303087c3676\",\"/knowledge-medium/src/context/repo.js\":\"573f7902a71fd44e\",\"/knowledge-medium/src/data/aliasClaim.js\":\"54710a5090322462\",\"/knowledge-medium/src/data/aliasSeatNamespace.js\":\"f1279f3515c114d2\",\"/knowledge-medium/src/data/api/blockData.js\":\"ec0e4538235f590d\",\"/knowledge-medium/src/data/api/blockType.js\":\"7479b6973e1cec06\",\"/knowledge-medium/src/data/api/changeScope.js\":\"0189602cab59d1a4\",\"/knowledge-medium/src/data/api/codecs.js\":\"2e301a1bfd6de35a\",\"/knowledge-medium/src/data/api/derivedData.js\":\"41bfe9e3eecb90e9\",\"/knowledge-medium/src/data/api/errors.js\":\"b86810aef9675552\",\"/knowledge-medium/src/data/api/events.js\":\"67c506020de77135\",\"/knowledge-medium/src/data/api/handle.js\":\"3430252fe194ee13\",\"/knowledge-medium/src/data/api/index.js\":\"499192c7c08dbed1\",\"/knowledge-medium/src/data/api/mutator.js\":\"9d9e2d11e48edd3b\",\"/knowledge-medium/src/data/api/processor.js\":\"b8b14279c5cbd8ac\",\"/knowledge-medium/src/data/api/propertySchema.js\":\"1219f15c88953d05\",\"/knowledge-medium/src/data/api/query.js\":\"ce3dc9ea135f9bf8\",\"/knowledge-medium/src/data/api/sameTxProcessor.js\":\"3733b08e640c9921\",\"/knowledge-medium/src/data/api/schema.js\":\"3430252fe194ee13\",\"/knowledge-medium/src/data/api/tx.js\":\"3430252fe194ee13\",\"/knowledge-medium/src/data/api/typedBlockQuery.js\":\"b9a7502d1f2149f9\",\"/knowledge-medium/src/data/api/user.js\":\"838f19c33e1feafa\",\"/knowledge-medium/src/data/api/valuePresetCore.js\":\"44f0338bbf20eb00\",\"/knowledge-medium/src/data/api/valuePresets.js\":\"ce69a0bb618fa62c\",\"/knowledge-medium/src/data/attachmentCleanerIOVerb.js\":\"2d981089eab6b230\",\"/knowledge-medium/src/data/block.js\":\"ed9585962905867e\",\"/knowledge-medium/src/data/blockCache.js\":\"5c1173c1f3010b35\",\"/knowledge-medium/src/data/blockId.js\":\"f72a621971ff2f65\",\"/knowledge-medium/src/data/blockLiveness.js\":\"63398553bf8a86a4\",\"/knowledge-medium/src/data/blockMerge.js\":\"e8c6146510b7f123\",\"/knowledge-medium/src/data/blockSchema.js\":\"c21bdb15b6b85c41\",\"/knowledge-medium/src/data/blockTypeLookup.js\":\"cf5a6fae21bf3150\",\"/knowledge-medium/src/data/blockTypes.js\":\"319d78e53f675f56\",\"/knowledge-medium/src/data/childrenView.js\":\"50c40026a1f821e8\",\"/knowledge-medium/src/data/clientContext.js\":\"4199461b81f841bf\",\"/knowledge-medium/src/data/dbFileSiblings.js\":\"5626392c358b5684\",\"/knowledge-medium/src/data/definitionSeeds.js\":\"f733787dda962ad6\",\"/knowledge-medium/src/data/derivedIds.js\":\"3776044ee58ab883\",\"/knowledge-medium/src/data/drawnSubtree.js\":\"50bd4e6383665858\",\"/knowledge-medium/src/data/facetBridge.js\":\"f9894fbad8c294e2\",\"/knowledge-medium/src/data/facets.js\":\"85e597c4e57989fe\",\"/knowledge-medium/src/data/globalState.js\":\"966292e4de348be6\",\"/knowledge-medium/src/data/internals/aliasClaimRederiveProcessor.js\":\"4b06f8ba716d864e\",\"/knowledge-medium/src/data/internals/ancestorBatch.js\":\"7d0b34698d028776\",\"/knowledge-medium/src/data/internals/blockTypeTypeifyProcessor.js\":\"24b208fd682247a8\",\"/knowledge-medium/src/data/internals/clientSchema.js\":\"5866c244f8c93d53\",\"/knowledge-medium/src/data/internals/commitPipeline.js\":\"d17db75a141816ee\",\"/knowledge-medium/src/data/internals/devAssertions.js\":\"eb4db80d48005c39\",\"/knowledge-medium/src/data/internals/firstSync.js\":\"9e37c769b4acd8c8\",\"/knowledge-medium/src/data/internals/freshInitialLoad.js\":\"29d31b64ab33fb37\",\"/knowledge-medium/src/data/internals/graphBackfillClaim.js\":\"aa1c4a76ff833d0f\",\"/knowledge-medium/src/data/internals/handleStore.js\":\"3772755da0411d1e\",\"/knowledge-medium/src/data/internals/idleMarkerJobs.js\":\"56d1fbe34e9b66c3\",\"/knowledge-medium/src/data/internals/initialDownload.js\":\"044f39f7f3e980ec\",\"/knowledge-medium/src/data/internals/initializeClientDatabase.js\":\"55277f06af11d791\",\"/knowledge-medium/src/data/internals/jsonCanonical.js\":\"21dc05dbe44abfd9\",\"/knowledge-medium/src/data/internals/kernelInvalidation.js\":\"54eeaf56c19ada07\",\"/knowledge-medium/src/data/internals/kernelProcessors.js\":\"67d74a4eff2c0a8b\",\"/knowledge-medium/src/data/internals/kernelQueries.js\":\"8cd9695bfa1cdab3\",\"/knowledge-medium/src/data/internals/mergeTypeMembershipProcessor.js\":\"1e3d33d7f746ea87\",\"/knowledge-medium/src/data/internals/normalizeReferencesProcessor.js\":\"a916401bc70f2779\",\"/knowledge-medium/src/data/internals/paneInteractionInvalidation.js\":\"c8e0836ea0b6238b\",\"/knowledge-medium/src/data/internals/poolInstrumentation.js\":\"ded4e10b8e50dcf1\",\"/knowledge-medium/src/data/internals/processorRunner.js\":\"0b3201c11993569e\",\"/knowledge-medium/src/data/internals/propertyCellBackfill.js\":\"7e9c99370211ccd1\",\"/knowledge-medium/src/data/internals/propertyChildMint.js\":\"40cc90a56d03cacb\",\"/knowledge-medium/src/data/internals/propertyChildrenProcessor.js\":\"99323a7c15729bb4\",\"/knowledge-medium/src/data/internals/propertyDefinitionChangeProcessor.js\":\"3c8e1c0143d879bb\",\"/knowledge-medium/src/data/internals/propertyDefinitionSynthesis.js\":\"96eef89fb93ae570\",\"/knowledge-medium/src/data/internals/propertyEditRefusal.js\":\"701ff43083bb73df\",\"/knowledge-medium/src/data/internals/propertyKeyScan.js\":\"3214f9f263f0df31\",\"/knowledge-medium/src/data/internals/propertySchemaResolution.js\":\"31ae64b20401dd26\",\"/knowledge-medium/src/data/internals/propertyValueEdits.js\":\"0111ede25197eef6\",\"/knowledge-medium/src/data/internals/raiseProtocol.js\":\"5df0f83244e97074\",\"/knowledge-medium/src/data/internals/readBatch.js\":\"56aa9d651fb44ab3\",\"/knowledge-medium/src/data/internals/readerCatchUp.js\":\"19b0a8e66cb72818\",\"/knowledge-medium/src/data/internals/refProjection.js\":\"d3d66a3fc08a9244\",\"/knowledge-medium/src/data/internals/referenceTargetLookups.js\":\"83b8b86c86459af1\",\"/knowledge-medium/src/data/internals/referenceTargetProcessor.js\":\"75248419cc3fec9f\",\"/knowledge-medium/src/data/internals/replayMerge.js\":\"6ffb82051588351f\",\"/knowledge-medium/src/data/internals/sqlBinds.js\":\"5d54984af44f2d3f\",\"/knowledge-medium/src/data/internals/syncObserver/analyzeOwedOnGrowth.js\":\"798730bec04f94ac\",\"/knowledge-medium/src/data/internals/syncObserver/arrivalProcessors.js\":\"180a77414a540135\",\"/knowledge-medium/src/data/internals/syncObserver/invalidate.js\":\"4168ff8d8e9a1db4\",\"/knowledge-medium/src/data/internals/syncObserver/materialize.js\":\"32c5a57356b612f9\",\"/knowledge-medium/src/data/internals/syncObserver/observer.js\":\"8d7f9f5ae03e5f62\",\"/knowledge-medium/src/data/internals/syncObserver/reconcile.js\":\"688be2513389cbac\",\"/knowledge-medium/src/data/internals/timingMetrics.js\":\"9166a5729056c533\",\"/knowledge-medium/src/data/internals/treeQueries.js\":\"8fa2e0199247b9e1\",\"/knowledge-medium/src/data/internals/txEngine.js\":\"04dc7f3e96d59879\",\"/knowledge-medium/src/data/internals/txSnapshots.js\":\"5f982d45ab23a846\",\"/knowledge-medium/src/data/internals/typedBlockQuery.js\":\"658fac3be4d8989c\",\"/knowledge-medium/src/data/internals/undoManager.js\":\"21be709602b15ba3\",\"/knowledge-medium/src/data/invalidation.js\":\"2c598934ca9874cc\",\"/knowledge-medium/src/data/kernelDataExtension.js\":\"bb30cc1fae159457\",\"/knowledge-medium/src/data/kernelPage.js\":\"20f6733996e3e2f5\",\"/knowledge-medium/src/data/kernelValuePresetCores.js\":\"4b06f250fcb8b05d\",\"/knowledge-medium/src/data/localDbCorruptionSignal.js\":\"5f7ce2db496e7fd5\",\"/knowledge-medium/src/data/localDbStorage.js\":\"9ac0a9d88e0b3cb3\",\"/knowledge-medium/src/data/localDbVfs.js\":\"449ddfb705ebe925\",\"/knowledge-medium/src/data/localSchema.js\":\"5a979e1a343f06e1\",\"/knowledge-medium/src/data/maintenance.js\":\"7d7bf6b9a8b97e08\",\"/knowledge-medium/src/data/mergeProperties.js\":\"7fadb87803509d5e\",\"/knowledge-medium/src/data/metricsConsoleHook.js\":\"562e33bc41b65aad\",\"/knowledge-medium/src/data/migrationsPage.js\":\"25be33ad9d87488c\",\"/knowledge-medium/src/data/mutators.js\":\"4f82e073665b76b9\",\"/knowledge-medium/src/data/orderKey.js\":\"ddd2433f0c167c3f\",\"/knowledge-medium/src/data/orderKeyPlacement.js\":\"bef0b39ebf7a3056\",\"/knowledge-medium/src/data/outlineSurface.js\":\"42e897e6fb031441\",\"/knowledge-medium/src/data/pendingEditorContent.js\":\"fc670467c4722811\",\"/knowledge-medium/src/data/pendingUploadsSql.js\":\"5395164d117b16d8\",\"/knowledge-medium/src/data/pluginStateExtensions.js\":\"b679713de306eb32\",\"/knowledge-medium/src/data/powerSyncLogger.js\":\"e578bf214a120ed4\",\"/knowledge-medium/src/data/projectorRuntime.js\":\"25e13b2f696510dc\",\"/knowledge-medium/src/data/properties.js\":\"ce6c9e96233f233d\",\"/knowledge-medium/src/data/propertiesPage.js\":\"22eafe3477abd262\",\"/knowledge-medium/src/data/propertyChildren.js\":\"16cbae645830509c\",\"/knowledge-medium/src/data/propertyDefinitionFanout.js\":\"981349028f9acbb1\",\"/knowledge-medium/src/data/propertyDefinitionMetadata.js\":\"83254490a1f0d8e0\",\"/knowledge-medium/src/data/propertyDefinitionRegistry.js\":\"2293755da6d487f7\",\"/knowledge-medium/src/data/propertyDisplayMode.js\":\"ba9677cb112562af\",\"/knowledge-medium/src/data/propertyRowCreation.js\":\"10196bc6364dcb04\",\"/knowledge-medium/src/data/propertySchemaCreation.js\":\"8d402a6fc4314a97\",\"/knowledge-medium/src/data/propertySeeds.js\":\"a8cdf0a4d8832372\",\"/knowledge-medium/src/data/recentsPage.js\":\"d132b3081074919d\",\"/knowledge-medium/src/data/refTargetComparableProperty.js\":\"7f4f2de65e83988a\",\"/knowledge-medium/src/data/referenceBlock.js\":\"c0618e7b03703e38\",\"/knowledge-medium/src/data/rejectedUploads.js\":\"f0cde23ae2b315cd\",\"/knowledge-medium/src/data/releasePowerSyncConnection.js\":\"8cc49ae9e2464b1b\",\"/knowledge-medium/src/data/repo.js\":\"142db7711e6f5cd2\",\"/knowledge-medium/src/data/repoProvider.js\":\"f7771ec1579857ba\",\"/knowledge-medium/src/data/rowProperty.js\":\"ae880bd7aefa48ee\",\"/knowledge-medium/src/data/searchFilter.js\":\"c1bc614a56ee7924\",\"/knowledge-medium/src/data/seedIdentityLedger.js\":\"f01d96710a257eb0\",\"/knowledge-medium/src/data/stateBlocks.js\":\"5605159de944bbdd\",\"/knowledge-medium/src/data/structuralEditPolicy.js\":\"3a890cb4a08064e4\",\"/knowledge-medium/src/data/structuralInsert.js\":\"4ad0b540973bfe4f\",\"/knowledge-medium/src/data/subtreeDelete.js\":\"cf2584ff77fc0a36\",\"/knowledge-medium/src/data/syncStreamLock.js\":\"6da2af921f47a46d\",\"/knowledge-medium/src/data/syncedTableSqlRecognizer.js\":\"bbbcb0b8e915cde9\",\"/knowledge-medium/src/data/syncedTableWriteGuard.js\":\"471bc5c427cf4be8\",\"/knowledge-medium/src/data/targets.js\":\"e30ddf1dcfa99dcd\",\"/knowledge-medium/src/data/typeColors.js\":\"3e9cbc657668ad32\",\"/knowledge-medium/src/data/typeDefinitionMetadata.js\":\"af6f471b5cb6e88f\",\"/knowledge-medium/src/data/typeDefinitionRegistry.js\":\"7a16a4fdf0ca7d8d\",\"/knowledge-medium/src/data/typeExtraction.js\":\"6c98dab91ab6b42c\",\"/knowledge-medium/src/data/typeInitialValues.js\":\"d328191b0643d5f4\",\"/knowledge-medium/src/data/typePropertyGroups.js\":\"3ac9a41c87cf20b9\",\"/knowledge-medium/src/data/typeSeeds.js\":\"bc5158d7cdbbf2ce\",\"/knowledge-medium/src/data/typeTagger.js\":\"5c8f6a16facf04f2\",\"/knowledge-medium/src/data/typedRecords.js\":\"686ee31446b6770f\",\"/knowledge-medium/src/data/typesPage.js\":\"d983687ac79f3082\",\"/knowledge-medium/src/data/userPrefs.js\":\"b13734d29bab2f15\",\"/knowledge-medium/src/data/userSchemasService.js\":\"45487bae5a466baa\",\"/knowledge-medium/src/data/userTypesService.js\":\"226c48498f4b7c00\",\"/knowledge-medium/src/data/valuePresetRegistry.js\":\"e1f7452ef4ad202b\",\"/knowledge-medium/src/data/visibleChildren.js\":\"b06f8b30f1cf4e7a\",\"/knowledge-medium/src/data/workspaceConversion.js\":\"ee97509e3ee91be5\",\"/knowledge-medium/src/data/workspaceFirstSync.js\":\"298afd04b688982e\",\"/knowledge-medium/src/data/workspaceIdNamespace.js\":\"2d65d080d7c97968\",\"/knowledge-medium/src/data/workspaceSchema.js\":\"7990bc6d1c5d27f4\",\"/knowledge-medium/src/data/workspaces.js\":\"9890ea441f5e4e11\",\"/knowledge-medium/src/data/writeAheadLog.js\":\"7449ac8cb88c186c\",\"/knowledge-medium/src/data/writeAheadVfsProbe.worker.js\":\"93996b46ecc18221\",\"/knowledge-medium/src/editor/BlockPasteShellDecorator.js\":\"ed15a9b792e227c5\",\"/knowledge-medium/src/editor/atTrigger.js\":\"8c567b473755f83a\",\"/knowledge-medium/src/editor/autocomplete.js\":\"a96234deb9b24346\",\"/knowledge-medium/src/editor/codeMirrorExtensions.js\":\"d5ff7357f32814b3\",\"/knowledge-medium/src/editor/contentFlush.js\":\"6639af867c37f673\",\"/knowledge-medium/src/editor/defaultInteractions.js\":\"b80aaf458d153e65\",\"/knowledge-medium/src/editor/editSettleSignal.js\":\"83dbf3be8fe3e75f\",\"/knowledge-medium/src/editor/insertImage.js\":\"b389704e8b6f125b\",\"/knowledge-medium/src/editor/referenceCompletionRange.js\":\"0cf1db521c64d4f4\",\"/knowledge-medium/src/editor/referenceTargetTypes.js\":\"630eb4c0f34d72b6\",\"/knowledge-medium/src/editor/syntaxContext.js\":\"0c4618bcec2e11a5\",\"/knowledge-medium/src/editor/triggerMatch.js\":\"2d13421c1d963529\",\"/knowledge-medium/src/extensions/AppRuntimeProvider.js\":\"a871caeb43e4945f\",\"/knowledge-medium/src/extensions/BlockFocusShellDecorator.js\":\"cdeccd4979fbc569\",\"/knowledge-medium/src/extensions/ExtensionRenderBoundary.js\":\"6b92ae33ab1f74e9\",\"/knowledge-medium/src/extensions/PanelContentRecovery.js\":\"b0ad838176d8f25a\",\"/knowledge-medium/src/extensions/apiCatalog.js\":\"736d98f2dbf527ae\",\"/knowledge-medium/src/extensions/appRuntimeController.js\":\"171406c83787a638\",\"/knowledge-medium/src/extensions/approveExtensionHere.js\":\"c35ac083be12ab51\",\"/knowledge-medium/src/extensions/armedCutAppMount.js\":\"f3ce86c162a26ac0\",\"/knowledge-medium/src/extensions/batchableKeyedStore.js\":\"48c18a65643d6bd8\",\"/knowledge-medium/src/extensions/blockInteraction.js\":\"1caa1e5f7538b8b0\",\"/knowledge-medium/src/extensions/blockSelectionAction.js\":\"8453430db1416cd1\",\"/knowledge-medium/src/extensions/buildApprovalRecord.js\":\"5fb7ff61ca6bf0dc\",\"/knowledge-medium/src/extensions/compileExtensionModule.js\":\"48188cc6be81750f\",\"/knowledge-medium/src/extensions/compiledModuleCache.js\":\"89d282063f8553b6\",\"/knowledge-medium/src/extensions/confirmExtensionApproval.js\":\"66ff4dea573ac996\",\"/knowledge-medium/src/extensions/continuousGestures.js\":\"6213048348cb2728\",\"/knowledge-medium/src/extensions/core.js\":\"d01c92e807d7a6d9\",\"/knowledge-medium/src/extensions/defaultRenderers.js\":\"4605fb8b108e73bb\",\"/knowledge-medium/src/extensions/definitionFanoutAppMount.js\":\"48e235f73d34ff63\",\"/knowledge-medium/src/extensions/dialogAppMount.js\":\"013e24c42486e8be\",\"/knowledge-medium/src/extensions/dynamicExtensionSeeds.js\":\"deca5baf4cb262f9\",\"/knowledge-medium/src/extensions/dynamicExtensions.js\":\"7b347fd2df14f5d3\",\"/knowledge-medium/src/extensions/exampleExtensions.js\":\"616eda98c8822a84\",\"/knowledge-medium/src/extensions/extensionApprovalStatus.js\":\"9b442a4e1b6b263b\",\"/knowledge-medium/src/extensions/extensionImportPolicy.js\":\"a6b5e73ccdb8bd7f\",\"/knowledge-medium/src/extensions/extensionLoadErrorToast.js\":\"a8413887b85db5bb\",\"/knowledge-medium/src/extensions/extensionLoadErrors.js\":\"9da9d6ba4f257f4c\",\"/knowledge-medium/src/extensions/extensionLookup.js\":\"904f161170fb3da9\",\"/knowledge-medium/src/extensions/extensionToggles.js\":\"74943c3c4d43422e\",\"/knowledge-medium/src/extensions/extensionUtilitiesCss.js\":\"6a98e63786a8dcfd\",\"/knowledge-medium/src/extensions/extensionsUnderReview.js\":\"a41f9e127b3312f1\",\"/knowledge-medium/src/extensions/kernelPageDeletionGuard.js\":\"6854937a13410889\",\"/knowledge-medium/src/extensions/liveRuntime.js\":\"aeaf6ee1dcff71e5\",\"/knowledge-medium/src/extensions/normalizeExtensionSource.js\":\"34745ec315ff6abb\",\"/knowledge-medium/src/extensions/openExtensionsSettings.js\":\"954486969bf9d103\",\"/knowledge-medium/src/extensions/overridesCache.js\":\"da91b4fb09921af1\",\"/knowledge-medium/src/extensions/pluginIds.js\":\"c21c80481b32cf79\",\"/knowledge-medium/src/extensions/processorRejectionToast.js\":\"7c7fe1172b2c0230\",\"/knowledge-medium/src/extensions/runtimeActions.js\":\"2522456ddbd82157\",\"/knowledge-medium/src/extensions/runtimeContext.js\":\"e7d910cb58ddb575\",\"/knowledge-medium/src/extensions/staticAppExtensions.js\":\"d536d6a5c5978214\",\"/knowledge-medium/src/extensions/staticDataExtensions.js\":\"ae1b1705db8c8824\",\"/knowledge-medium/src/extensions/toastAppMount.js\":\"2eefc9b027eef79b\",\"/knowledge-medium/src/extensions/transpileExtension.js\":\"bcadca73099397fe\",\"/knowledge-medium/src/extensions/useOverrides.js\":\"226fc93e598772d5\",\"/knowledge-medium/src/extensions/useShortcutSurfaceActivations.js\":\"945818b9151aea06\",\"/knowledge-medium/src/facets/discoverToggleTree.js\":\"e4f0c3e8b898e7ff\",\"/knowledge-medium/src/facets/facet.js\":\"b7c4bbd74397a45f\",\"/knowledge-medium/src/facets/resolveAppRuntime.js\":\"32281691823fbee6\",\"/knowledge-medium/src/facets/runtimeEvents.js\":\"3519023970b744e4\",\"/knowledge-medium/src/facets/togglable.js\":\"54079c2581746624\",\"/knowledge-medium/src/facets/variantFacet.js\":\"f229fbee8d426a26\",\"/knowledge-medium/src/facets/verbFacet.js\":\"3165ca47b8e1d34e\",\"/knowledge-medium/src/hooks/block.js\":\"8013a525abad310d\",\"/knowledge-medium/src/hooks/focusedChild.js\":\"047651fec479a081\",\"/knowledge-medium/src/hooks/propertySchemas.js\":\"dedc673a24117bd2\",\"/knowledge-medium/src/hooks/typeRegistry.js\":\"62ead9b8ee36fb5a\",\"/knowledge-medium/src/hooks/useAncestorCrumbs.js\":\"86c19de2ae591320\",\"/knowledge-medium/src/hooks/useAutocompleteListbox.js\":\"bd463387265dd951\",\"/knowledge-medium/src/hooks/useDebouncedSearch.js\":\"2b03e665fe9d5366\",\"/knowledge-medium/src/hooks/useDebouncedValue.js\":\"f1e3b42043faab8f\",\"/knowledge-medium/src/hooks/useFacetValue.js\":\"1f8a278a30e1fafa\",\"/knowledge-medium/src/hooks/useIsFocalRender.js\":\"3c30888a8c5b7567\",\"/knowledge-medium/src/hooks/useIsReadOnly.js\":\"2f55d9db1836aad4\",\"/knowledge-medium/src/hooks/useMaterializeBacklog.js\":\"28069fa1d8bfce39\",\"/knowledge-medium/src/hooks/useMinuteClock.js\":\"35e16ede2235103e\",\"/knowledge-medium/src/hooks/usePanelLayoutProjection.js\":\"0a7331e170034144\",\"/knowledge-medium/src/hooks/usePendingInvitations.js\":\"866389da24c9e1b3\",\"/knowledge-medium/src/hooks/useRendererRegistry.js\":\"06a479bf8a5ab9c5\",\"/knowledge-medium/src/hooks/useRetainedFieldRows.js\":\"24e2f00c9d0ddcf9\",\"/knowledge-medium/src/hooks/useWorkspaces.js\":\"36ef764c1db45b9b\",\"/knowledge-medium/src/lib/utils.js\":\"7b48dad69c64d6e3\",\"/knowledge-medium/src/main.js\":\"ca9e8dbc5bc86930\",\"/knowledge-medium/src/markdown/MarkdownImage.js\":\"6431fdaae4a99a04\",\"/knowledge-medium/src/markdown/blockSeparators.js\":\"e55e4400383d733f\",\"/knowledge-medium/src/markdown/context.js\":\"708ce2f4be9d6de9\",\"/knowledge-medium/src/markdown/defaultMarkdownExtension.js\":\"6cbe77b76268dedf\",\"/knowledge-medium/src/markdown/extensions.js\":\"a482a04a12597d6f\",\"/knowledge-medium/src/markdown/renderMarkdownHtml.js\":\"1ccc676c8bcd10ad\",\"/knowledge-medium/src/markdown/sourceLines.js\":\"a757db8e0f73662e\",\"/knowledge-medium/src/markdown/sourceSpan.js\":\"7ef42b1913515307\",\"/knowledge-medium/src/minimal-editor.js\":\"dc49619077e08b9b\",\"/knowledge-medium/src/paste/armedCut.js\":\"ac36f59b577aef7f\",\"/knowledge-medium/src/paste/captureMediaVerb.js\":\"5d3fb53101e6adb5\",\"/knowledge-medium/src/paste/clipboard.js\":\"f468c8fda8375503\",\"/knowledge-medium/src/paste/decision.js\":\"4321183db0147410\",\"/knowledge-medium/src/paste/operations.js\":\"8c3a545cf4d022f3\",\"/knowledge-medium/src/plugins/account-header/AccountHeaderItem.js\":\"2881bf884385c0ab\",\"/knowledge-medium/src/plugins/account-header/index.js\":\"d76d24b055b2bd74\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/AgentStatusChip.js\":\"cc3da002d760d193\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askAgent.js\":\"615c3f7782c447bc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/askedStore.js\":\"9252763304aec314\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/cancelAgent.js\":\"94c45caaca27dd12\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/chipState.js\":\"2fb0923bc4dc01bc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/dataExtension.js\":\"5ca8ddb3acc8c20d\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/index.js\":\"a60a093bd77fb3bc\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/resumeCommand.js\":\"c0e440841e3b5032\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/retryAgent.js\":\"a56d144363251525\",\"/knowledge-medium/src/plugins/agent-dispatch-companion/schema.js\":\"c030bd25197a5a7b\",\"/knowledge-medium/src/plugins/agent-runtime/AgentTokensDialog.js\":\"de5cf3866a697d7e\",\"/knowledge-medium/src/plugins/agent-runtime/BridgePairingDialog.js\":\"214d1205e61b13f5\",\"/knowledge-medium/src/plugins/agent-runtime/addMedia.js\":\"ba80e343315a06e0\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/backlinks.js\":\"4fc92a982bfebec3\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/block.js\":\"b9112cc30e235d69\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/context.js\":\"15a1788f6f4259e6\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/displayIds.js\":\"af686c4421ea008c\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/index.js\":\"81ac482d5e36ea61\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/outline.js\":\"a8e91c3fc3a0a2c1\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/properties.js\":\"7cd0487746daf6d8\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/refs.js\":\"151597ebbe4cd793\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/resolveRef.js\":\"180dd1c1445c4aad\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/search.js\":\"10690cca601fb949\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/shared.js\":\"90213578d7a11671\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/sqlRows.js\":\"b749c34dc1799da9\",\"/knowledge-medium/src/plugins/agent-runtime/agentViews/text.js\":\"ce37f60ed05b027b\",\"/knowledge-medium/src/plugins/agent-runtime/agentWrites.js\":\"90e16f2e7336f78d\",\"/knowledge-medium/src/plugins/agent-runtime/authoringCatalog.js\":\"4853c5fa2c287f04\",\"/knowledge-medium/src/plugins/agent-runtime/blockRefTargets.js\":\"a72195836ec747d2\",\"/knowledge-medium/src/plugins/agent-runtime/bridge.js\":\"bdba3c81f1df7f29\",\"/knowledge-medium/src/plugins/agent-runtime/bridgeLoop.js\":\"2cd398bda69ac2f5\",\"/knowledge-medium/src/plugins/agent-runtime/changeHistory.js\":\"d8ecb903737910e5\",\"/knowledge-medium/src/plugins/agent-runtime/commands.js\":\"13965c4ad5a90912\",\"/knowledge-medium/src/plugins/agent-runtime/commentsCommands.js\":\"a42a6017404c6039\",\"/knowledge-medium/src/plugins/agent-runtime/dataExtension.js\":\"555d75a502f07b36\",\"/knowledge-medium/src/plugins/agent-runtime/dataModelGuide.js\":\"ed7df5c3b5d2c26c\",\"/knowledge-medium/src/plugins/agent-runtime/dayPropertyInputs.js\":\"4cee32b2f9136813\",\"/knowledge-medium/src/plugins/agent-runtime/describeRuntime.js\":\"24883350e82a46ca\",\"/knowledge-medium/src/plugins/agent-runtime/extensionLint.js\":\"ed55d9b1a6824c93\",\"/knowledge-medium/src/plugins/agent-runtime/grainAudit.js\":\"b40e21b1f4c218ad\",\"/knowledge-medium/src/plugins/agent-runtime/healthCommand.js\":\"0c57b77c21f40c99\",\"/knowledge-medium/src/plugins/agent-runtime/index.js\":\"1d0d2da8e156f497\",\"/knowledge-medium/src/plugins/agent-runtime/presetIdentity.js\":\"9fc370b19169c0ad\",\"/knowledge-medium/src/plugins/agent-runtime/propertyRegistrationAudit.js\":\"a637dd6505e0d43d\",\"/knowledge-medium/src/plugins/agent-runtime/protocol.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/agent-runtime/readMedia.js\":\"993bb0043010ee39\",\"/knowledge-medium/src/plugins/agent-runtime/schema.js\":\"05cca9730a3c08bd\",\"/knowledge-medium/src/plugins/agent-runtime/serialization.js\":\"4fea943e0c0ca2f3\",\"/knowledge-medium/src/plugins/agent-runtime/targets.js\":\"571c16d41bcac42d\",\"/knowledge-medium/src/plugins/agent-runtime/tokens.js\":\"3b332de60c84444d\",\"/knowledge-medium/src/plugins/agent-runtime/watchEvents.js\":\"71b4793cb0f8bb72\",\"/knowledge-medium/src/plugins/agent-runtime/workspaceGuard.js\":\"e1b7dcc7a1d92e90\",\"/knowledge-medium/src/plugins/agent-runtime/writeCommands.js\":\"762dbd4d853259b4\",\"/knowledge-medium/src/plugins/alias/AliasCollisionToast.js\":\"080b34882702c848\",\"/knowledge-medium/src/plugins/alias/DuplicateNameBanner.js\":\"b21d73e913ce6287\",\"/knowledge-medium/src/plugins/alias/collisionMerge.js\":\"503fc7210aa795d6\",\"/knowledge-medium/src/plugins/alias/dataExtension.js\":\"dc7bd1992ca51211\",\"/knowledge-medium/src/plugins/alias/index.js\":\"8f49ea2346ab8b66\",\"/knowledge-medium/src/plugins/alias/mergeCollisionAction.js\":\"32e35b93798bae4b\",\"/knowledge-medium/src/plugins/alias/pageStyling.js\":\"1540666019ddbfad\",\"/knowledge-medium/src/plugins/alias/rejectionToast.js\":\"adb49a3fcdf4be0c\",\"/knowledge-medium/src/plugins/alias/syncProcessor.js\":\"18e62d21464c3392\",\"/knowledge-medium/src/plugins/annotations/actions.js\":\"8457983d654f98fa\",\"/knowledge-medium/src/plugins/annotations/addComment.js\":\"c60a1854c297548b\",\"/knowledge-medium/src/plugins/annotations/anchor.js\":\"3421feb78fc6f251\",\"/knowledge-medium/src/plugins/annotations/anchorState.js\":\"08248b0f47fdedbe\",\"/knowledge-medium/src/plugins/annotations/commentCard.js\":\"e27784ad575fde7d\",\"/knowledge-medium/src/plugins/annotations/commentLinks.js\":\"071fb447e229f892\",\"/knowledge-medium/src/plugins/annotations/commentMoveActions.js\":\"7ca170c4901b1e7e\",\"/knowledge-medium/src/plugins/annotations/commentTargetPicker.js\":\"bcee2f56105215cf\",\"/knowledge-medium/src/plugins/annotations/confirmThreadDeletion.js\":\"4872281a14c44fbb\",\"/knowledge-medium/src/plugins/annotations/container.js\":\"5a527acb2c984231\",\"/knowledge-medium/src/plugins/annotations/dataExtension.js\":\"07712203c0e35a7d\",\"/knowledge-medium/src/plugins/annotations/deleteComment.js\":\"7a8e65816829fe91\",\"/knowledge-medium/src/plugins/annotations/highlights.js\":\"58b5a659e10ddb0e\",\"/knowledge-medium/src/plugins/annotations/index.js\":\"e3ae9a0d09e4ca1b\",\"/knowledge-medium/src/plugins/annotations/linkedCommentsPill.js\":\"3f9782e7257b1127\",\"/knowledge-medium/src/plugins/annotations/margin.js\":\"d45c1cf8a23674a1\",\"/knowledge-medium/src/plugins/annotations/marginAnchorLinks.js\":\"7dfadcb9819ae2f9\",\"/knowledge-medium/src/plugins/annotations/marginSchema.js\":\"63f2d67afafbec77\",\"/knowledge-medium/src/plugins/annotations/newComment.js\":\"67c381c435413457\",\"/knowledge-medium/src/plugins/annotations/placement.js\":\"a348c9119fdf7adf\",\"/knowledge-medium/src/plugins/annotations/queries.js\":\"71eb9d0ab561ecd1\",\"/knowledge-medium/src/plugins/annotations/quotePosition.js\":\"11971c5e4f1b0c45\",\"/knowledge-medium/src/plugins/annotations/quotedIn.js\":\"1d3814b51c6261c3\",\"/knowledge-medium/src/plugins/annotations/quotedRange.js\":\"fd5e011099f22b9f\",\"/knowledge-medium/src/plugins/annotations/rangeRefs.js\":\"abc76d25d4583ccb\",\"/knowledge-medium/src/plugins/annotations/readHighlights.js\":\"d2952c6d2713652e\",\"/knowledge-medium/src/plugins/annotations/readSelection.js\":\"d502fafb9d4dfdea\",\"/knowledge-medium/src/plugins/annotations/readSelectionUi.js\":\"6d41696d1443fe39\",\"/knowledge-medium/src/plugins/annotations/reanchor.js\":\"03b87236968c9665\",\"/knowledge-medium/src/plugins/annotations/schema.js\":\"1435c662e4cd5f3f\",\"/knowledge-medium/src/plugins/annotations/scope.js\":\"1854925d4e634774\",\"/knowledge-medium/src/plugins/annotations/scopeThreads.js\":\"2a024df3782d64ae\",\"/knowledge-medium/src/plugins/annotations/splitRetarget.js\":\"b1f87674024bbd37\",\"/knowledge-medium/src/plugins/annotations/suggestionCard.js\":\"eaa55b064c02a16b\",\"/knowledge-medium/src/plugins/annotations/suggestions.js\":\"95004ecbd3ddc1d1\",\"/knowledge-medium/src/plugins/annotations/summaries.js\":\"a765e4401a5211a7\",\"/knowledge-medium/src/plugins/annotations/summaryBatch.js\":\"d71a36eac4481b64\",\"/knowledge-medium/src/plugins/annotations/surface.js\":\"482a32641a81f318\",\"/knowledge-medium/src/plugins/annotations/threadNavigation.js\":\"e7daf61cb46c706d\",\"/knowledge-medium/src/plugins/annotations/threads.js\":\"984f11dbf71c0781\",\"/knowledge-medium/src/plugins/annotations/ui.js\":\"e27d74560fc38a9c\",\"/knowledge-medium/src/plugins/annotations/uiStore.js\":\"d1609c3c0e817a72\",\"/knowledge-medium/src/plugins/app-intents/appIntents.js\":\"a60fe749fb656e37\",\"/knowledge-medium/src/plugins/app-intents/confirmSharedContent.js\":\"20e9f3776e2f6b18\",\"/knowledge-medium/src/plugins/app-intents/index.js\":\"f3e900773220a87f\",\"/knowledge-medium/src/plugins/app-update-prompt/index.js\":\"24b86f81cd126b96\",\"/knowledge-medium/src/plugins/app-update-prompt/status.js\":\"4fd5b76b2d95d795\",\"/knowledge-medium/src/plugins/attachments/CleanupAttachmentsDialog.js\":\"794707288a2c3ff0\",\"/knowledge-medium/src/plugins/attachments/MediaBlockRenderer.js\":\"34c56767cbeb1077\",\"/knowledge-medium/src/plugins/attachments/MediaDownLaneReplicator.js\":\"337b7a55ceefc486\",\"/knowledge-medium/src/plugins/attachments/MediaUploadReconciler.js\":\"ca866439cf5e9e68\",\"/knowledge-medium/src/plugins/attachments/assetDownLane.js\":\"7599c3b746d44243\",\"/knowledge-medium/src/plugins/attachments/assetResolver.js\":\"e69cfb006999d53d\",\"/knowledge-medium/src/plugins/attachments/assetUpload.js\":\"ff567e85033cb0c6\",\"/knowledge-medium/src/plugins/attachments/attachmentCleanerIO.js\":\"fc3681294e2edda7\",\"/knowledge-medium/src/plugins/attachments/audit/audit.js\":\"9340dc14c02771e1\",\"/knowledge-medium/src/plugins/attachments/audit/paginate.js\":\"778f6876fc78e97e\",\"/knowledge-medium/src/plugins/attachments/audit/report.js\":\"2111c76971267855\",\"/knowledge-medium/src/plugins/attachments/audit/scan.js\":\"98bf8e4ad13d3d65\",\"/knowledge-medium/src/plugins/attachments/audit/supabaseAuditIO.js\":\"27926aadce04c580\",\"/knowledge-medium/src/plugins/attachments/audit/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/attachments/blobStore.js\":\"da71271ba1e926b5\",\"/knowledge-medium/src/plugins/attachments/browserMedia.js\":\"5dc2294ecc51727b\",\"/knowledge-medium/src/plugins/attachments/byteStore.js\":\"ba4d3d196c6f619d\",\"/knowledge-medium/src/plugins/attachments/cleanerIO.js\":\"a188368f68704111\",\"/knowledge-medium/src/plugins/attachments/cleanupAttachments.js\":\"3ecf1e9b42fbf64c\",\"/knowledge-medium/src/plugins/attachments/dataExtension.js\":\"61f74958444d9146\",\"/knowledge-medium/src/plugins/attachments/downLane.js\":\"f868af0cbfe9feca\",\"/knowledge-medium/src/plugins/attachments/index.js\":\"54b1f50af455fc5d\",\"/knowledge-medium/src/plugins/attachments/insertImageContribution.js\":\"5c2223f8cc72d881\",\"/knowledge-medium/src/plugins/attachments/laneArming.js\":\"07e2b59c161bffa8\",\"/knowledge-medium/src/plugins/attachments/laneLock.js\":\"73fadb1969202bcf\",\"/knowledge-medium/src/plugins/attachments/mediaBlock.js\":\"722e01c2aa23c1aa\",\"/knowledge-medium/src/plugins/attachments/mediaCapture.js\":\"df5b09eaf15e7eb8\",\"/knowledge-medium/src/plugins/attachments/mediaLanes.js\":\"43110f0d7f7583d5\",\"/knowledge-medium/src/plugins/attachments/mediaViewers.js\":\"7b3a9f66ccef9ec1\",\"/knowledge-medium/src/plugins/attachments/mediaViewersFacet.js\":\"e6fdc69c0cd950b4\",\"/knowledge-medium/src/plugins/attachments/pasteCapture.js\":\"5714b3772d76ce9d\",\"/knowledge-medium/src/plugins/attachments/resolver.js\":\"5059157d2ee38d85\",\"/knowledge-medium/src/plugins/attachments/retryUploadsAction.js\":\"0ba79eae6b430e06\",\"/knowledge-medium/src/plugins/attachments/storagePaths.js\":\"f30c66177d491be1\",\"/knowledge-medium/src/plugins/attachments/uploadDrain.js\":\"10edd32a20801a14\",\"/knowledge-medium/src/plugins/attachments/uploadLaneStatus.js\":\"82daafa3a1d01ee3\",\"/knowledge-medium/src/plugins/attachments/uploadReconcile.js\":\"590cf216069c9c03\",\"/knowledge-medium/src/plugins/attachments/uploadRecovery.js\":\"4e2bfcd51b88f398\",\"/knowledge-medium/src/plugins/attachments/uploadStore.js\":\"1bbf9c119330474f\",\"/knowledge-medium/src/plugins/attachments/useAssetObjectUrl.js\":\"05c0250b55ebf313\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksEmptyState.js\":\"f8b673c0838c7ce5\",\"/knowledge-medium/src/plugins/backlinks-view/BacklinksViewSection.js\":\"6d2be3d5cfc02930\",\"/knowledge-medium/src/plugins/backlinks-view/facet.js\":\"f066e68e62a2c163\",\"/knowledge-medium/src/plugins/backlinks-view/index.js\":\"dc71f90b805dcc1c\",\"/knowledge-medium/src/plugins/backlinks-view/prop.js\":\"b55f062b22596b7b\",\"/knowledge-medium/src/plugins/backlinks/BacklinkFilters.js\":\"cd3f04d0d18d0c51\",\"/knowledge-medium/src/plugins/backlinks/BacklinksFilterPropertyEditor.js\":\"28fb74d34f7f3e1d\",\"/knowledge-medium/src/plugins/backlinks/BlockEntry.js\":\"addd117855152033\",\"/knowledge-medium/src/plugins/backlinks/LinkedReferences.js\":\"2b19ebf9f4a1563f\",\"/knowledge-medium/src/plugins/backlinks/backlinkBreadcrumbShortcuts.js\":\"36be7f0b0748717d\",\"/knowledge-medium/src/plugins/backlinks/dailyNoteDefaults.js\":\"e48897e25e3a3dd8\",\"/knowledge-medium/src/plugins/backlinks/dataExtension.js\":\"ba6ae94c2ff8384f\",\"/knowledge-medium/src/plugins/backlinks/edgeExclusions.js\":\"923c80d9c771fda8\",\"/knowledge-medium/src/plugins/backlinks/filterProperty.js\":\"032d658734ff553a\",\"/knowledge-medium/src/plugins/backlinks/index.js\":\"8279c6769c82c493\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/InlineBacklinkCount.js\":\"b3c7668bfc697aba\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/applies.js\":\"ead011ff7cdd29d9\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/countQuery.js\":\"53496d21dfe0047f\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/expansionStore.js\":\"44d7b3d0753a53e6\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/index.js\":\"de07d8b4264c4268\",\"/knowledge-medium/src/plugins/backlinks/inline-counts/useBacklinkCount.js\":\"3732c0eb42996afb\",\"/knowledge-medium/src/plugins/backlinks/presentationInvalidation.js\":\"5d857eda0b5ead5f\",\"/knowledge-medium/src/plugins/backlinks/propertyEditorOverride.js\":\"3894159749e58bde\",\"/knowledge-medium/src/plugins/backlinks/propertyFilter.js\":\"a1876b79cd249d25\",\"/knowledge-medium/src/plugins/backlinks/query.js\":\"217902db81300e10\",\"/knowledge-medium/src/plugins/backlinks/resolveFilter.js\":\"d076424f6d5f1a35\",\"/knowledge-medium/src/plugins/backlinks/sourceBatch.js\":\"3533a88de6412507\",\"/knowledge-medium/src/plugins/backlinks/sources.js\":\"be9828382dfe5e68\",\"/knowledge-medium/src/plugins/backlinks/useBacklinks.js\":\"c24ef13eba5929bd\",\"/knowledge-medium/src/plugins/backlinks/useStoredBacklinkFilter.js\":\"eb1068acd148aeef\",\"/knowledge-medium/src/plugins/birthday/BirthdayCelebration.js\":\"ffbfad3df0834484\",\"/knowledge-medium/src/plugins/birthday/BirthdayOverlay.js\":\"ba77fa98900e47a8\",\"/knowledge-medium/src/plugins/birthday/gate.js\":\"f9bf2c59e5475cdf\",\"/knowledge-medium/src/plugins/birthday/index.js\":\"caa46c32179083de\",\"/knowledge-medium/src/plugins/birthday/wolfTheme.js\":\"207bc521ce0b3646\",\"/knowledge-medium/src/plugins/block-drag/BlockDragLayer.js\":\"d77e4c2080fd69e2\",\"/knowledge-medium/src/plugins/block-drag/dragController.js\":\"d71647d94eedfaec\",\"/knowledge-medium/src/plugins/block-drag/dropTarget.js\":\"6e56340df41e0217\",\"/knowledge-medium/src/plugins/block-drag/index.js\":\"b392f0d023a33936\",\"/knowledge-medium/src/plugins/block-drag/projection.js\":\"bf7a6cdbfddd34d4\",\"/knowledge-medium/src/plugins/block-info/BlockMetaCard.js\":\"356447004a04919c\",\"/knowledge-medium/src/plugins/block-info/index.js\":\"75872043d6475801\",\"/knowledge-medium/src/plugins/block-tagging/AddTagDialog.js\":\"0a75ed793c0f22fc\",\"/knowledge-medium/src/plugins/block-tagging/BlockTagsConfigEditor.js\":\"9009da297e2c3994\",\"/knowledge-medium/src/plugins/block-tagging/TagNameIssueHint.js\":\"42ca129f8ded00da\",\"/knowledge-medium/src/plugins/block-tagging/addTagAction.js\":\"a820a6a64f023cba\",\"/knowledge-medium/src/plugins/block-tagging/appendTag.js\":\"de43a4c5ec93d9de\",\"/knowledge-medium/src/plugins/block-tagging/config.js\":\"4bf440b86b8a2011\",\"/knowledge-medium/src/plugins/block-tagging/dataExtension.js\":\"30196da688e0285b\",\"/knowledge-medium/src/plugins/block-tagging/index.js\":\"58fd2c7ab007ec0d\",\"/knowledge-medium/src/plugins/block-tagging/propertyEditorOverride.js\":\"69e864de9a898e5d\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbList.js\":\"03b8cfde9a7e841f\",\"/knowledge-medium/src/plugins/breadcrumbs/BreadcrumbRenderer.js\":\"eec2899151e19231\",\"/knowledge-medium/src/plugins/breadcrumbs/Breadcrumbs.js\":\"43ca79470549773f\",\"/knowledge-medium/src/plugins/breadcrumbs/PromotableBreadcrumbList.js\":\"fa8cc8111796e344\",\"/knowledge-medium/src/plugins/breadcrumbs/breadcrumbPreview.js\":\"3a060ebae120c4fd\",\"/knowledge-medium/src/plugins/breadcrumbs/index.js\":\"b2349c1ffee2d2c0\",\"/knowledge-medium/src/plugins/breadcrumbs/usePromotableBreadcrumb.js\":\"cb709eef10fc06ec\",\"/knowledge-medium/src/plugins/character-counter/CharacterCountItem.js\":\"cec5dd931f342b0e\",\"/knowledge-medium/src/plugins/character-counter/ProfilePropertyEditor.js\":\"2c788d03141fc2b7\",\"/knowledge-medium/src/plugins/character-counter/actions.js\":\"ff688039e47c2541\",\"/knowledge-medium/src/plugins/character-counter/blockType.js\":\"ccf13334d9f505dc\",\"/knowledge-medium/src/plugins/character-counter/charCount.js\":\"6c9e4d4c4561867b\",\"/knowledge-medium/src/plugins/character-counter/dataExtension.js\":\"b7b3bf7106fc4fac\",\"/knowledge-medium/src/plugins/character-counter/index.js\":\"c17efaa03ddfcb17\",\"/knowledge-medium/src/plugins/character-counter/profiles.js\":\"bb33308b0fe5cd73\",\"/knowledge-medium/src/plugins/character-counter/properties.js\":\"24e07a60764aaaf1\",\"/knowledge-medium/src/plugins/character-counter/subtree.js\":\"603e09ba470aea21\",\"/knowledge-medium/src/plugins/character-counter/textCounts.js\":\"56b94eeca6493bbc\",\"/knowledge-medium/src/plugins/colemak-keybindings/index.js\":\"96452cdc42aa6ad2\",\"/knowledge-medium/src/plugins/command-palette/CommandPalette.js\":\"38e8a07442fd5efe\",\"/knowledge-medium/src/plugins/command-palette/HeaderItem.js\":\"1212d0e554c64cd5\",\"/knowledge-medium/src/plugins/command-palette/context.js\":\"79e315350e22349d\",\"/knowledge-medium/src/plugins/command-palette/index.js\":\"b99e4087913455c4\",\"/knowledge-medium/src/plugins/command-palette/selection.js\":\"5e4d395d5ac9d4b3\",\"/knowledge-medium/src/plugins/command-palette/toggleStore.js\":\"2d933cf09b764854\",\"/knowledge-medium/src/plugins/command-palette/useCommandPaletteActions.js\":\"3fd2193fb639d790\",\"/knowledge-medium/src/plugins/contributors/ContributorBadges.js\":\"8fc60320f0cc62ff\",\"/knowledge-medium/src/plugins/contributors/ProfilePicture.js\":\"609a64fc5b7dd1e1\",\"/knowledge-medium/src/plugins/contributors/author.js\":\"f4b41678766a1c22\",\"/knowledge-medium/src/plugins/contributors/codeMirrorExtensions.js\":\"e7ac827249805146\",\"/knowledge-medium/src/plugins/contributors/dataExtension.js\":\"6161789e450b57f9\",\"/knowledge-medium/src/plugins/contributors/index.js\":\"bcc1206a5b1c1174\",\"/knowledge-medium/src/plugins/contributors/mentionAutocomplete.js\":\"bea751df1f31bf72\",\"/knowledge-medium/src/plugins/contributors/processor.js\":\"20831b3c6940b0ae\",\"/knowledge-medium/src/plugins/contributors/profiles.js\":\"cb08c0cee0393ead\",\"/knowledge-medium/src/plugins/contributors/queries.js\":\"2b18312a651cc996\",\"/knowledge-medium/src/plugins/contributors/schema.js\":\"f2d78dde705817b1\",\"/knowledge-medium/src/plugins/contributors/useCommentAuthor.js\":\"296924998365f699\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/PanelCursorFollowsScroll.js\":\"a64fff412a7c46ca\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/followOrigin.js\":\"ee87524285523227\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/index.js\":\"1465a317297fc5af\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/settleScheduler.js\":\"b30e2fc643ffaa14\",\"/knowledge-medium/src/plugins/cursor-follows-scroll/viewportAnchor.js\":\"189f5ca4daff0c2b\",\"/knowledge-medium/src/plugins/daily-notes/CalendarGrid.js\":\"e57e8b141af7dfc9\",\"/knowledge-medium/src/plugins/daily-notes/DailyNotePicker.js\":\"3b416f6931a1d112\",\"/knowledge-medium/src/plugins/daily-notes/DateKeyboardScrubController.js\":\"1c88c137072204e4\",\"/knowledge-medium/src/plugins/daily-notes/DateNavDecorator.js\":\"a55c07aa41b1466c\",\"/knowledge-medium/src/plugins/daily-notes/DateScrubOverlay.js\":\"4f3259c622ec309b\",\"/knowledge-medium/src/plugins/daily-notes/DayPropertyControl.js\":\"84d4931205f1ec78\",\"/knowledge-medium/src/plugins/daily-notes/DayValueReferenceControl.js\":\"b46b38f864cd450a\",\"/knowledge-medium/src/plugins/daily-notes/HeaderItem.js\":\"137134f723e0cb6a\",\"/knowledge-medium/src/plugins/daily-notes/ReschedulePicker.js\":\"27e03a0b5a86b192\",\"/knowledge-medium/src/plugins/daily-notes/SpreadDatesDialog.js\":\"85e7e7588cf1ee39\",\"/knowledge-medium/src/plugins/daily-notes/actions.js\":\"c6033422342819c4\",\"/knowledge-medium/src/plugins/daily-notes/blockDateAdapter.js\":\"9693bc067c3e913b\",\"/knowledge-medium/src/plugins/daily-notes/calendar.js\":\"4d39b0182f8f7cc8\",\"/knowledge-medium/src/plugins/daily-notes/dailyNotes.js\":\"75a4f32e084df378\",\"/knowledge-medium/src/plugins/daily-notes/dataExtension.js\":\"6cbe0baaa20afaa6\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubActions.js\":\"0f2791444a43cbba\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGesture.js\":\"7e97e701ad8b4988\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubGestureActions.js\":\"9a6fe9a466096cfe\",\"/knowledge-medium/src/plugins/daily-notes/dateScrubRecognizer.js\":\"9648583d46fe828d\",\"/knowledge-medium/src/plugins/daily-notes/dayProperty.js\":\"25b24ed54ce84764\",\"/knowledge-medium/src/plugins/daily-notes/dayValueReferenceAdapter.js\":\"19d26b2b19cf5f5f\",\"/knowledge-medium/src/plugins/daily-notes/deletionGuard.js\":\"1c2ef107b56c047f\",\"/knowledge-medium/src/plugins/daily-notes/dueQuery.js\":\"8c70a5756b4d036e\",\"/knowledge-medium/src/plugins/daily-notes/index.js\":\"c6a28af9e77e3afe\",\"/knowledge-medium/src/plugins/daily-notes/landing.js\":\"047319619ed93691\",\"/knowledge-medium/src/plugins/daily-notes/localSchema.js\":\"a324f27c1ec744ec\",\"/knowledge-medium/src/plugins/daily-notes/referenceDateAdapter.js\":\"f304e9f03943d2b9\",\"/knowledge-medium/src/plugins/daily-notes/rescheduleAction.js\":\"daff8fdad0783915\",\"/knowledge-medium/src/plugins/daily-notes/schema.js\":\"0e7ff62d08e9c3d0\",\"/knowledge-medium/src/plugins/daily-notes/spreadBlockDates.js\":\"7c972f1c0565aa04\",\"/knowledge-medium/src/plugins/daily-notes/spreadDatesAction.js\":\"fbb3dd01241b103f\",\"/knowledge-medium/src/plugins/daily-notes/today.js\":\"70d8a4adba3e3be8\",\"/knowledge-medium/src/plugins/daily-notes/wikilinkDateDecorator.js\":\"b58781df629ff49f\",\"/knowledge-medium/src/plugins/data-integrity/ConsistencyAuditDialog.js\":\"b0e706024c799f11\",\"/knowledge-medium/src/plugins/data-integrity/audit.js\":\"25b78091d4ce1ec4\",\"/knowledge-medium/src/plugins/data-integrity/auditAction.js\":\"dd499c62b703a0f7\",\"/knowledge-medium/src/plugins/data-integrity/auditRanges.js\":\"48428cc314abe7c4\",\"/knowledge-medium/src/plugins/data-integrity/diagnosticsSource.js\":\"819cf5da83815ef0\",\"/knowledge-medium/src/plugins/data-integrity/divergenceScan.js\":\"25bd6fe6dc5c7aa1\",\"/knowledge-medium/src/plugins/data-integrity/index.js\":\"25eafba62e54a394\",\"/knowledge-medium/src/plugins/data-integrity/propertyChildrenChecks.js\":\"22a2638ffcacea06\",\"/knowledge-medium/src/plugins/data-integrity/referencesMirror.js\":\"2ce764fb2e7dbada\",\"/knowledge-medium/src/plugins/data-integrity/rowJson.js\":\"c8111981e683b28c\",\"/knowledge-medium/src/plugins/data-integrity/schedule.js\":\"0db95ecdffc65aa3\",\"/knowledge-medium/src/plugins/data-integrity/store.js\":\"85826f6c41badef5\",\"/knowledge-medium/src/plugins/db-maintenance/action.js\":\"2ef52b57a6f46dee\",\"/knowledge-medium/src/plugins/db-maintenance/index.js\":\"a4b7cfd8d7134c7c\",\"/knowledge-medium/src/plugins/db-maintenance/plugin.js\":\"1624ebccc633c890\",\"/knowledge-medium/src/plugins/db-mirror/DbMirrorSettingsDialog.js\":\"7b3e275a7e1817f0\",\"/knowledge-medium/src/plugins/db-mirror/actions.js\":\"35895b84c150009c\",\"/knowledge-medium/src/plugins/db-mirror/changeMarker.js\":\"83f19dd2b127e4f1\",\"/knowledge-medium/src/plugins/db-mirror/diagnostics.js\":\"da5ffe43bcebe58e\",\"/knowledge-medium/src/plugins/db-mirror/fileSystemAccess.js\":\"06791de359bd42fb\",\"/knowledge-medium/src/plugins/db-mirror/filenames.js\":\"435d37bc85ae7e74\",\"/knowledge-medium/src/plugins/db-mirror/index.js\":\"bb429ca060b539ed\",\"/knowledge-medium/src/plugins/db-mirror/mirror.js\":\"dfa5ef72ffba1115\",\"/knowledge-medium/src/plugins/db-mirror/runLock.js\":\"78ebff030dea4d5d\",\"/knowledge-medium/src/plugins/db-mirror/runtimeHealth.js\":\"302230784494ef1b\",\"/knowledge-medium/src/plugins/db-mirror/schedule.js\":\"32e0711e3e164b70\",\"/knowledge-medium/src/plugins/db-mirror/store.js\":\"fe0b32cfa3cc1fd0\",\"/knowledge-medium/src/plugins/default-themes/index.js\":\"0f66076cc2250405\",\"/knowledge-medium/src/plugins/default-themes/themes.js\":\"2f96a4b9d4058c48\",\"/knowledge-medium/src/plugins/diagnostics/facet.js\":\"872b2b442aafc96f\",\"/knowledge-medium/src/plugins/diagnostics/useDiagnostics.js\":\"2ae5f14a1001e1d4\",\"/knowledge-medium/src/plugins/extension-prompts/dismissals.js\":\"08b835f52817e022\",\"/knowledge-medium/src/plugins/extension-prompts/index.js\":\"2e1b8dc4f8a5beba\",\"/knowledge-medium/src/plugins/extension-prompts/status.js\":\"64d4c1f7ad0f1105\",\"/knowledge-medium/src/plugins/extension-prompts/store.js\":\"46e65666727e7230\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsOverridesEditor.js\":\"6465a8359fb600c1\",\"/knowledge-medium/src/plugins/extensions-settings/ExtensionsSettings.js\":\"a961055e51e5100f\",\"/knowledge-medium/src/plugins/extensions-settings/actions.js\":\"759c00f9c052e996\",\"/knowledge-medium/src/plugins/extensions-settings/config.js\":\"b1e561f1db03fcc4\",\"/knowledge-medium/src/plugins/extensions-settings/dataExtension.js\":\"b19f5ca064dc726f\",\"/knowledge-medium/src/plugins/extensions-settings/effect.js\":\"57549feccda10052\",\"/knowledge-medium/src/plugins/extensions-settings/index.js\":\"284674b4db751bcd\",\"/knowledge-medium/src/plugins/extensions-settings/propertyEditorOverride.js\":\"cebc9ad57a0067f3\",\"/knowledge-medium/src/plugins/extensions-settings/useToggleTree.js\":\"da6ffb1394c32f9e\",\"/knowledge-medium/src/plugins/extract-type/ExtractTypeDialog.js\":\"2b66bc90c6855fcd\",\"/knowledge-medium/src/plugins/extract-type/FindTypeInstancesDialog.js\":\"3ad67c87f97d6d28\",\"/knowledge-medium/src/plugins/extract-type/PropertyShapePicker.js\":\"4557dca66203552c\",\"/knowledge-medium/src/plugins/extract-type/action.js\":\"e4c66896ec25567b\",\"/knowledge-medium/src/plugins/extract-type/index.js\":\"102a7b9a4bcd488f\",\"/knowledge-medium/src/plugins/find-replace/FindReplaceDialog.js\":\"5bf30947fbdfbb49\",\"/knowledge-medium/src/plugins/find-replace/HeaderItem.js\":\"0e76b1a2207c176c\",\"/knowledge-medium/src/plugins/find-replace/dataExtension.js\":\"e097fed72e8c15dc\",\"/knowledge-medium/src/plugins/find-replace/index.js\":\"9e4ff884f599cc55\",\"/knowledge-medium/src/plugins/find-replace/search.js\":\"d9200e05301d99fb\",\"/knowledge-medium/src/plugins/find-replace/toggleStore.js\":\"e3de00d779032b17\",\"/knowledge-medium/src/plugins/find-replace/types.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/plugins/geo/LocationPropertyEditor.js\":\"fae900b2660f169a\",\"/knowledge-medium/src/plugins/geo/MapView.js\":\"73683f3c9d7545ae\",\"/knowledge-medium/src/plugins/geo/blockTypes.js\":\"5a1f9c54aaeda62d\",\"/knowledge-medium/src/plugins/geo/codeMirrorExtensions.js\":\"603cad0e46f49fab\",\"/knowledge-medium/src/plugins/geo/createOrFindPlace.js\":\"3615115f9887a406\",\"/knowledge-medium/src/plugins/geo/currentLocation.js\":\"7b192eb6ad6aebc4\",\"/knowledge-medium/src/plugins/geo/dataExtension.js\":\"ca2c457c148e8193\",\"/knowledge-medium/src/plugins/geo/geoContentDecorator.js\":\"e2bba3670b0c5ad4\",\"/knowledge-medium/src/plugins/geo/googlePlacesClient.js\":\"9747f481b577fd6b\",\"/knowledge-medium/src/plugins/geo/index.js\":\"f27292993b63c0d1\",\"/knowledge-medium/src/plugins/geo/locationsPage.js\":\"e420893ec2727bc0\",\"/knowledge-medium/src/plugins/geo/mapViewport.js\":\"4cf62afbdcbba429\",\"/knowledge-medium/src/plugins/geo/pickCurrentLocation.js\":\"6314e6fd9608f7fa\",\"/knowledge-medium/src/plugins/geo/placeAutocomplete.js\":\"42e82f015cdce8db\",\"/knowledge-medium/src/plugins/geo/placeNameCollision.js\":\"4d9754fba32aae96\",\"/knowledge-medium/src/plugins/geo/properties.js\":\"a5fa1b7d760b597b\",\"/knowledge-medium/src/plugins/geo/propertyEditorOverrides.js\":\"6a5d9bf4afa0bde9\",\"/knowledge-medium/src/plugins/geo/query.js\":\"7b604988aac150bc\",\"/knowledge-medium/src/plugins/geo/usePlaceSearch.js\":\"358f871d268bfb12\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupHeaderActionButton.js\":\"7dc71978c97db76b\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedBacklinksConfigEditor.js\":\"ad7e3fce2ac88428\",\"/knowledge-medium/src/plugins/grouped-backlinks/GroupedLinkedReferences.js\":\"fd988d62a50aa367\",\"/knowledge-medium/src/plugins/grouped-backlinks/config.js\":\"c89b5fec742f5be3\",\"/knowledge-medium/src/plugins/grouped-backlinks/dataExtension.js\":\"cecac988eba615bd\",\"/knowledge-medium/src/plugins/grouped-backlinks/facet.js\":\"7f47788c314edc48\",\"/knowledge-medium/src/plugins/grouped-backlinks/grouping.js\":\"a8b239e00e7929f3\",\"/knowledge-medium/src/plugins/grouped-backlinks/index.js\":\"041d35562b6e9180\",\"/knowledge-medium/src/plugins/grouped-backlinks/propertyEditorOverride.js\":\"a1451d8a90d68147\",\"/knowledge-medium/src/plugins/grouped-backlinks/query.js\":\"51c6c88d173b26a3\",\"/knowledge-medium/src/plugins/grouped-backlinks/resolveConfig.js\":\"4b75f9f09cad3280\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinks.js\":\"caffab61109d6b1f\",\"/knowledge-medium/src/plugins/grouped-backlinks/useGroupedBacklinksConfig.js\":\"b2ae363511dc01c7\",\"/knowledge-medium/src/plugins/html-document/HtmlDocumentContent.js\":\"42415a9f51c822f7\",\"/knowledge-medium/src/plugins/html-document/HtmlFrame.js\":\"624683df0eabd2d3\",\"/knowledge-medium/src/plugins/html-document/actions.js\":\"c41d8531ebfb75e1\",\"/knowledge-medium/src/plugins/html-document/blockType.js\":\"51307e905c8785ab\",\"/knowledge-medium/src/plugins/html-document/confirmRunScripts.js\":\"2884b424fa0d58f6\",\"/knowledge-medium/src/plugins/html-document/dataExtension.js\":\"f8b07778f029fb6e\",\"/knowledge-medium/src/plugins/html-document/frameAnnotations.js\":\"43f90a8481c79506\",\"/knowledge-medium/src/plugins/html-document/frameDocument.js\":\"6825a643e0a535e3\",\"/knowledge-medium/src/plugins/html-document/frameTheme.js\":\"13ea015879493c1c\",\"/knowledge-medium/src/plugins/html-document/index.js\":\"cc23c1f702451cc9\",\"/knowledge-medium/src/plugins/html-document/scriptConsent.js\":\"c24d1fbc11e44f40\",\"/knowledge-medium/src/plugins/html-document/sourceMap.js\":\"57242457b293945f\",\"/knowledge-medium/src/plugins/html-document/useDocumentScripts.js\":\"fa9dcc7d1772fb3c\",\"/knowledge-medium/src/plugins/interaction-metrics/index.js\":\"7edcce001352367b\",\"/knowledge-medium/src/plugins/interaction-metrics/record.js\":\"4dbf661d4ff50b3e\",\"/knowledge-medium/src/plugins/interaction-metrics/recordStore.js\":\"d84a63d4360ba057\",\"/knowledge-medium/src/plugins/interaction-metrics/responsiveness.js\":\"5fc1da2d4cf074d2\",\"/knowledge-medium/src/plugins/interaction-metrics/schedule.js\":\"a2d887d3db0afcd0\",\"/knowledge-medium/src/plugins/interaction-metrics/sessionContext.js\":\"048232c8dfa2ae50\",\"/knowledge-medium/src/plugins/keybindings-settings/KeyCaptureInput.js\":\"4c7b329f2e9027dd\",\"/knowledge-medium/src/plugins/keybindings-settings/KeybindingsEditor.js\":\"8f2bb8f6f58fafc4\",\"/knowledge-medium/src/plugins/keybindings-settings/actions.js\":\"8bccb3d08aa7b84a\",\"/knowledge-medium/src/plugins/keybindings-settings/config.js\":\"2e3d73be90112121\",\"/knowledge-medium/src/plugins/keybindings-settings/dataExtension.js\":\"85dcd81bf6dbad93\",\"/knowledge-medium/src/plugins/keybindings-settings/effect.js\":\"1ff7bc006327f678\",\"/knowledge-medium/src/plugins/keybindings-settings/index.js\":\"2661d221a116cd4c\",\"/knowledge-medium/src/plugins/keybindings-settings/keyCapture.js\":\"f2e489fb2496abec\",\"/knowledge-medium/src/plugins/keybindings-settings/overrideStore.js\":\"ed7e934a0e727112\",\"/knowledge-medium/src/plugins/keybindings-settings/propertyEditorOverride.js\":\"4d8a259e509fff62\",\"/knowledge-medium/src/plugins/left-sidebar/HeaderItem.js\":\"f5b9f188867a3453\",\"/knowledge-medium/src/plugins/left-sidebar/LeftSidebar.js\":\"e4f53ace5e0e0e1c\",\"/knowledge-medium/src/plugins/left-sidebar/actions.js\":\"8b2d00de08fc05ee\",\"/knowledge-medium/src/plugins/left-sidebar/facet.js\":\"1c11f5ff08993911\",\"/knowledge-medium/src/plugins/left-sidebar/index.js\":\"97424c53018d4198\",\"/knowledge-medium/src/plugins/left-sidebar/shortcuts.js\":\"4e97d44a39105e6f\",\"/knowledge-medium/src/plugins/left-sidebar/toggleStore.js\":\"92688db7a7f18e94\",\"/knowledge-medium/src/plugins/merge-blocks/MergePicker.js\":\"dc2626d23890d91c\",\"/knowledge-medium/src/plugins/merge-blocks/index.js\":\"5ec2323a3efa05e0\",\"/knowledge-medium/src/plugins/merge-blocks/mergeAction.js\":\"bb18550dda339569\",\"/knowledge-medium/src/plugins/merge-blocks/strategy.js\":\"10174595f9114575\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/Button.js\":\"9bbe82b4d332faea\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/MobileBottomNav.js\":\"e189874eca5dff6a\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/defaultItems.js\":\"95b7f4fba0096e83\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/facet.js\":\"85b9cb3d343a0e12\",\"/knowledge-medium/src/plugins/mobile-bottom-nav/index.js\":\"54b687af4b943830\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/MobileKeyboardToolbar.js\":\"874c27a9da7ccefb\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/actions.js\":\"d61207798e7de290\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/defaultItems.js\":\"1aaad46fa0730562\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/facet.js\":\"e1a154e4974becd5\",\"/knowledge-medium/src/plugins/mobile-keyboard-toolbar/index.js\":\"18862888ea25d7d1\",\"/knowledge-medium/src/plugins/move-blocks/MoveDestinationPicker.js\":\"aa4062d131a7ef72\",\"/knowledge-medium/src/plugins/move-blocks/blockSubtreeMembership.js\":\"508f41e25bf1222b\",\"/knowledge-medium/src/plugins/move-blocks/contextMenuItem.js\":\"3a9c202c4e37a47d\",\"/knowledge-medium/src/plugins/move-blocks/index.js\":\"e04625a2b5145a93\",\"/knowledge-medium/src/plugins/move-blocks/moveAction.js\":\"eefeea056c8efc4d\",\"/knowledge-medium/src/plugins/move-blocks/moveBlocks.js\":\"8d460f4b3430f939\",\"/knowledge-medium/src/plugins/move-blocks/selectionAfterMove.js\":\"50349fa22a9608da\",\"/knowledge-medium/src/plugins/onboarding/TutorialBanner.js\":\"0a5ce53661b16305\",\"/knowledge-medium/src/plugins/onboarding/action.js\":\"a4902c7a2f73173e\",\"/knowledge-medium/src/plugins/onboarding/bannerDismissal.js\":\"1356663385d00466\",\"/knowledge-medium/src/plugins/onboarding/documents/cheatSheet.js\":\"1ccf2471c35c2be1\",\"/knowledge-medium/src/plugins/onboarding/index.js\":\"c6b824ad8879e1f9\",\"/knowledge-medium/src/plugins/onboarding/keys.js\":\"804975203b7a38a8\",\"/knowledge-medium/src/plugins/onboarding/landing.js\":\"2b59baf33c398dd0\",\"/knowledge-medium/src/plugins/onboarding/outline.js\":\"686fa966d29f9368\",\"/knowledge-medium/src/plugins/onboarding/seed.js\":\"124851305d464ff9\",\"/knowledge-medium/src/plugins/perf-monitor/PerfTrendDialog.js\":\"1fb845a417bc23c7\",\"/knowledge-medium/src/plugins/perf-monitor/analyze.js\":\"52356c50f4cab5b0\",\"/knowledge-medium/src/plugins/perf-monitor/diagnosticsSource.js\":\"27f53288fa60dfee\",\"/knowledge-medium/src/plugins/perf-monitor/index.js\":\"def9a4baad09863b\",\"/knowledge-medium/src/plugins/perf-monitor/load.js\":\"c2801cf2cadaaf21\",\"/knowledge-medium/src/plugins/perf-monitor/monitorRun.js\":\"c23f275f1e46db79\",\"/knowledge-medium/src/plugins/perf-monitor/schedule.js\":\"36c3aa7a333ef863\",\"/knowledge-medium/src/plugins/perf-monitor/series.js\":\"c4016b852dcacff6\",\"/knowledge-medium/src/plugins/perf-monitor/store.js\":\"36738aed989e2d82\",\"/knowledge-medium/src/plugins/perf-monitor/trendAction.js\":\"657e9238098bcd2c\",\"/knowledge-medium/src/plugins/perf-monitor/verdict.js\":\"06813ae51b73851d\",\"/knowledge-medium/src/plugins/plain-outliner/clickToEditAction.js\":\"09c7945077ed6e91\",\"/knowledge-medium/src/plugins/plain-outliner/index.js\":\"99d90bb7c88416a7\",\"/knowledge-medium/src/plugins/plain-outliner/interactions.js\":\"3bad40b692088e30\",\"/knowledge-medium/src/plugins/properties-migration/ConfirmMigrationDialog.js\":\"e0ea48b15270ea78\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGate.js\":\"07b4ef5001dfc921\",\"/knowledge-medium/src/plugins/properties-migration/MigrationGateDialog.js\":\"a755634729d17381\",\"/knowledge-medium/src/plugins/properties-migration/action.js\":\"bd5fa5416dc2b208\",\"/knowledge-medium/src/plugins/properties-migration/index.js\":\"9775ac117fc5bae4\",\"/knowledge-medium/src/plugins/properties-migration/localRunMessage.js\":\"7809a318942e1dda\",\"/knowledge-medium/src/plugins/properties-migration/plugin.js\":\"312630da72d2b01a\",\"/knowledge-medium/src/plugins/properties-migration/progressReport.js\":\"29e45d69572b1408\",\"/knowledge-medium/src/plugins/properties-migration/sweepProgress.js\":\"f6bd9ededa6813d5\",\"/knowledge-medium/src/plugins/property-rows/FieldRowRenderer.js\":\"121cc525e85b921e\",\"/knowledge-medium/src/plugins/property-rows/ValueRowRenderer.js\":\"9e9455dcfad330de\",\"/knowledge-medium/src/plugins/property-rows/actions.js\":\"e6869d6fc2b11f31\",\"/knowledge-medium/src/plugins/property-rows/autocomplete.js\":\"68f40a8f2b655fa1\",\"/knowledge-medium/src/plugins/property-rows/fieldRow.js\":\"16d59365dd5f9a3e\",\"/knowledge-medium/src/plugins/property-rows/index.js\":\"6aba4ae3cf4e4b32\",\"/knowledge-medium/src/plugins/property-rows/referenceWarning.js\":\"2a24fe8c2892306d\",\"/knowledge-medium/src/plugins/property-rows/valueAutocomplete.js\":\"eb49eaef8be4c978\",\"/knowledge-medium/src/plugins/property-rows/valueSchema.js\":\"cb156623aa9aaad0\",\"/knowledge-medium/src/plugins/quick-find/HeaderItem.js\":\"4061cfbf4d299eac\",\"/knowledge-medium/src/plugins/quick-find/QuickFind.js\":\"64e2ef6b084af65d\",\"/knowledge-medium/src/plugins/quick-find/index.js\":\"24d8d83fe744289d\",\"/knowledge-medium/src/plugins/quick-find/recents.js\":\"df72eca04a3d7ca6\",\"/knowledge-medium/src/plugins/quick-find/resultItems.js\":\"9339fd9f54483a43\",\"/knowledge-medium/src/plugins/quick-find/selection.js\":\"4f87fcce38b55699\",\"/knowledge-medium/src/plugins/quick-find/toggleStore.js\":\"50331564a3af60e1\",\"/knowledge-medium/src/plugins/recents/HeaderItem.js\":\"e5a00db985eacaff\",\"/knowledge-medium/src/plugins/recents/RecentsPageBlockRenderer.js\":\"5bf7e1613bb7544c\",\"/knowledge-medium/src/plugins/recents/grouping.js\":\"ad5b1878a8f3d9c9\",\"/knowledge-medium/src/plugins/recents/index.js\":\"7ca6883623643460\",\"/knowledge-medium/src/plugins/recents/target.js\":\"29a5d32825e1f711\",\"/knowledge-medium/src/plugins/references/codeMirrorExtensions.js\":\"d6e92ebdf04536a4\",\"/knowledge-medium/src/plugins/references/contentPrefill.js\":\"728a4c15c789efef\",\"/knowledge-medium/src/plugins/references/dataExtension.js\":\"aebff1b81241408d\",\"/knowledge-medium/src/plugins/references/index.js\":\"d2c518bc79aab5d8\",\"/knowledge-medium/src/plugins/references/inlineDeletedBlockRefsProcessor.js\":\"2de05cebb2ae7bde\",\"/knowledge-medium/src/plugins/references/invalidation.js\":\"519573942a096e28\",\"/knowledge-medium/src/plugins/references/localSchema.js\":\"5435b6728a091923\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/index.js\":\"a6d49cd3c278b0da\",\"/knowledge-medium/src/plugins/references/markdown/blockrefs/remark-blockrefs.js\":\"fe4df70e4322a174\",\"/knowledge-medium/src/plugins/references/markdown/index.js\":\"58c52aad60fe5a5c\",\"/knowledge-medium/src/plugins/references/markdown/referenceNode.js\":\"c2b52b71f66aa856\",\"/knowledge-medium/src/plugins/references/markdown/remark-reference-occurrences.js\":\"75244f2511f06032\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/Wikilink.js\":\"448e8b42ecbc05d0\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/index.js\":\"f4f8c175258c1cf3\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/remark-wikilinks.js\":\"89e25c4a454afc59\",\"/knowledge-medium/src/plugins/references/markdown/wikilinks/wikilinkDecorator.js\":\"cb691d34f4ba627a\",\"/knowledge-medium/src/plugins/references/mergeRetargetProcessor.js\":\"1cadb2247f418374\",\"/knowledge-medium/src/plugins/references/parseFence.js\":\"c410694ff374f951\",\"/knowledge-medium/src/plugins/references/referenceParser.js\":\"3b62c2d698c3e5a0\",\"/knowledge-medium/src/plugins/references/referenceProjection.js\":\"1426a52107a023ac\",\"/knowledge-medium/src/plugins/references/referencesProcessor.js\":\"c44400104d790ac1\",\"/knowledge-medium/src/plugins/references/renameProcessor.js\":\"8858f82d99731c05\",\"/knowledge-medium/src/plugins/references/spanReplacement.js\":\"2be475857bcb2dd6\",\"/knowledge-medium/src/plugins/rich-paste/htmlToOutline.js\":\"677a141899ad6d20\",\"/knowledge-medium/src/plugins/rich-paste/index.js\":\"1b76d6e6436e9ca2\",\"/knowledge-medium/src/plugins/rich-paste/normalizeClipboardDom.js\":\"ecc8c3f8887d0930\",\"/knowledge-medium/src/plugins/rich-paste/pasteDecision.js\":\"8c8ba14520dba751\",\"/knowledge-medium/src/plugins/roam-import/action.js\":\"a7766df84ffe3d66\",\"/knowledge-medium/src/plugins/roam-import/blockIds.js\":\"5fbda647c273efa4\",\"/knowledge-medium/src/plugins/roam-import/content.js\":\"5ee80db16f37c06d\",\"/knowledge-medium/src/plugins/roam-import/effect.js\":\"e9857e2901e106eb\",\"/knowledge-medium/src/plugins/roam-import/ids.js\":\"e930a915cca618ec\",\"/knowledge-medium/src/plugins/roam-import/import.js\":\"b138d5c2e2afcc7c\",\"/knowledge-medium/src/plugins/roam-import/index.js\":\"e0490eb06add47ad\",\"/knowledge-medium/src/plugins/roam-import/plan.js\":\"4d447046be25e8e2\",\"/knowledge-medium/src/plugins/roam-import/plugin.js\":\"729bd27fe4e8b556\",\"/knowledge-medium/src/plugins/roam-import/promotion.js\":\"732c5462fa7a3305\",\"/knowledge-medium/src/plugins/roam-import/properties.js\":\"f774150eea358bb2\",\"/knowledge-medium/src/plugins/roam-import/references.js\":\"c9c6ae1e22a1cd7c\",\"/knowledge-medium/src/plugins/roam-import/report.js\":\"4eade1686e704f10\",\"/knowledge-medium/src/plugins/roam-import/roamMemo.js\":\"96ef719e3677ad0a\",\"/knowledge-medium/src/plugins/roam-import/runtime.js\":\"7c01598528dfac17\",\"/knowledge-medium/src/plugins/roam-import/schemaReconciliation.js\":\"6d854e5fe63c4557\",\"/knowledge-medium/src/plugins/roam-import/srsMarkers.js\":\"ef604299f910ae5e\",\"/knowledge-medium/src/plugins/roam-import/todo.js\":\"2180d925a33655e7\",\"/knowledge-medium/src/plugins/roam-import/typeCandidates.js\":\"e1295a0bc2d3de9f\",\"/knowledge-medium/src/plugins/roam-import/types.js\":\"26c4ab567a6255a3\",\"/knowledge-medium/src/plugins/search-health/index.js\":\"b852df2867755fa9\",\"/knowledge-medium/src/plugins/search-health/store.js\":\"d053d0ec78e85cf2\",\"/knowledge-medium/src/plugins/shortcut-help/HeaderItem.js\":\"34e99294fed29de9\",\"/knowledge-medium/src/plugins/shortcut-help/ShortcutHelpOverlay.js\":\"86d8c21034f92954\",\"/knowledge-medium/src/plugins/shortcut-help/index.js\":\"bf5e7de3007ac90c\",\"/knowledge-medium/src/plugins/shortcut-help/model.js\":\"bb17d16ee74ea6f1\",\"/knowledge-medium/src/plugins/shortcut-help/toggleStore.js\":\"a333f773c2c6bafa\",\"/knowledge-medium/src/plugins/shortcut-help/useKeyInspector.js\":\"3119b812c5bd8a14\",\"/knowledge-medium/src/plugins/spatial-navigation/PanelFocusRecovery.js\":\"9aa1441908fcfcd2\",\"/knowledge-medium/src/plugins/spatial-navigation/ShellDecorator.js\":\"6f573c99aaaec590\",\"/knowledge-medium/src/plugins/spatial-navigation/actions.js\":\"3305ccbc1c61b894\",\"/knowledge-medium/src/plugins/spatial-navigation/exclusionsFacet.js\":\"504660b203764f1b\",\"/knowledge-medium/src/plugins/spatial-navigation/index.js\":\"f9717cca962f06e5\",\"/knowledge-medium/src/plugins/spatial-navigation/shell.js\":\"e7f1c8a5f9c9457b\",\"/knowledge-medium/src/plugins/spatial-navigation/surface.js\":\"bc1b3d264ad40e64\",\"/knowledge-medium/src/plugins/spatial-navigation/walker.js\":\"a45e602d7d81b907\",\"/knowledge-medium/src/plugins/srs-rescheduling/RescheduleToast.js\":\"591a1f76ccb24db5\",\"/knowledge-medium/src/plugins/srs-rescheduling/dataExtension.js\":\"a2cf3e9b9280e574\",\"/knowledge-medium/src/plugins/srs-rescheduling/index.js\":\"8f88e58cc9d14664\",\"/knowledge-medium/src/plugins/srs-rescheduling/indicator.js\":\"16fc002ee901ae50\",\"/knowledge-medium/src/plugins/srs-rescheduling/moveSrsState.js\":\"dd93ebc5844faa72\",\"/knowledge-medium/src/plugins/srs-rescheduling/rescheduleDecorator.js\":\"217722f88f420f62\",\"/knowledge-medium/src/plugins/srs-rescheduling/scheduler.js\":\"b17eb754b7642ea9\",\"/knowledge-medium/src/plugins/srs-rescheduling/schema.js\":\"fbea8c3963ed1dbb\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsBlockDateAdapter.js\":\"cc5afac7a41f841d\",\"/knowledge-medium/src/plugins/srs-rescheduling/srsClipboard.js\":\"92393ac7c9ecf70b\",\"/knowledge-medium/src/plugins/srs-rescheduling/swipeRightDecorator.js\":\"c52d71a6c5b86bc6\",\"/knowledge-medium/src/plugins/srs-review/DailyNoteReviewHint.js\":\"b32276ed4856822b\",\"/knowledge-medium/src/plugins/srs-review/DeckPicker.js\":\"1a4e99604006d9f1\",\"/knowledge-medium/src/plugins/srs-review/ReviewControls.js\":\"d741ed052067946e\",\"/knowledge-medium/src/plugins/srs-review/ReviewDeckRenderer.js\":\"40be022b163f7a98\",\"/knowledge-medium/src/plugins/srs-review/ReviewSession.js\":\"fb6ac83e116c26fb\",\"/knowledge-medium/src/plugins/srs-review/actions.js\":\"0bb8fd58b9daf8c9\",\"/knowledge-medium/src/plugins/srs-review/archive.js\":\"ecaf487b5efbdd4a\",\"/knowledge-medium/src/plugins/srs-review/dataExtension.js\":\"4c41c98a596188c9\",\"/knowledge-medium/src/plugins/srs-review/deck.js\":\"d2dff13ed57f5a85\",\"/knowledge-medium/src/plugins/srs-review/dueQuery.js\":\"ef447c9f0caeb77d\",\"/knowledge-medium/src/plugins/srs-review/gradeDecision.js\":\"71aeb171541e556e\",\"/knowledge-medium/src/plugins/srs-review/index.js\":\"03eaf089b1b9dcb8\",\"/knowledge-medium/src/plugins/srs-review/keyHints.js\":\"8febcba6d55eb1b4\",\"/knowledge-medium/src/plugins/srs-review/reviewCardLayout.js\":\"9a77b30b84a94596\",\"/knowledge-medium/src/plugins/srs-review/reviewProgress.js\":\"09a618b896c2a408\",\"/knowledge-medium/src/plugins/srs-review/schema.js\":\"071c3bdf6bb09493\",\"/knowledge-medium/src/plugins/srs-review/useDueCards.js\":\"69e34d680fbd9254\",\"/knowledge-medium/src/plugins/startup-metrics/index.js\":\"626df6ddfdbaae8d\",\"/knowledge-medium/src/plugins/startup-metrics/record.js\":\"ce7d84a3cd93991b\",\"/knowledge-medium/src/plugins/storage-persistence/index.js\":\"672cefffdaf293b7\",\"/knowledge-medium/src/plugins/storage-persistence/persistenceStatus.js\":\"089f9249e17d1308\",\"/knowledge-medium/src/plugins/storage-persistence/requestAction.js\":\"4c0d99039cda6d2d\",\"/knowledge-medium/src/plugins/supertags/TypeChipsDecorator.js\":\"2bb748c33640ff9e\",\"/knowledge-medium/src/plugins/supertags/codeMirrorExtensions.js\":\"efbf3ac2ba82e6e1\",\"/knowledge-medium/src/plugins/supertags/index.js\":\"592e6a098a59a724\",\"/knowledge-medium/src/plugins/supertags/typeAutocomplete.js\":\"fd46103fa1194b3d\",\"/knowledge-medium/src/plugins/swipe-quick-actions/SwipeActionMenu.js\":\"b55f4791e611b9a7\",\"/knowledge-medium/src/plugins/swipe-quick-actions/actions.js\":\"8c58df00f37aba5f\",\"/knowledge-medium/src/plugins/swipe-quick-actions/anchor.js\":\"520fda392df9069e\",\"/knowledge-medium/src/plugins/swipe-quick-actions/events.js\":\"67a24ef9af0fb455\",\"/knowledge-medium/src/plugins/swipe-quick-actions/gestureActions.js\":\"b39d0dc03b94e6ee\",\"/knowledge-medium/src/plugins/swipe-quick-actions/index.js\":\"67bfacdde93c646c\",\"/knowledge-medium/src/plugins/swipe-quick-actions/swipeRecognizer.js\":\"5b8424b4f6b2ce58\",\"/knowledge-medium/src/plugins/sync-metrics/collect.js\":\"79ec5b998cf4b240\",\"/knowledge-medium/src/plugins/sync-metrics/index.js\":\"decdffff996aa988\",\"/knowledge-medium/src/plugins/sync-metrics/record.js\":\"aed9f7abd17972a1\",\"/knowledge-medium/src/plugins/system-status/RejectionDialog.js\":\"b932584ed179f6ca\",\"/knowledge-medium/src/plugins/system-status/SystemStatusHeaderItem.js\":\"dad4834a639389c3\",\"/knowledge-medium/src/plugins/system-status/index.js\":\"87348d9b01c20660\",\"/knowledge-medium/src/plugins/system-status/model.js\":\"a457b491accb88e5\",\"/knowledge-medium/src/plugins/system-status/queueCounts.js\":\"85dc205525ed8ed2\",\"/knowledge-medium/src/plugins/system-status/rejectedHelpers.js\":\"011c14348a21af00\",\"/knowledge-medium/src/plugins/system-status/rematerializeAction.js\":\"233dc95a86cc2fd1\",\"/knowledge-medium/src/plugins/system-status/useHysteresis.js\":\"14e16be104ace4c0\",\"/knowledge-medium/src/plugins/tables/ColumnHeaders.js\":\"be071ddead2be352\",\"/knowledge-medium/src/plugins/tables/QueryUi.js\":\"c60c4fc0f33d6a70\",\"/knowledge-medium/src/plugins/tables/TableLayout.js\":\"4367f3bfb56ff4b5\",\"/knowledge-medium/src/plugins/tables/actions.js\":\"d71ba942fb3c9e2d\",\"/knowledge-medium/src/plugins/tables/cellEdits.js\":\"9cd333fbf5c07677\",\"/knowledge-medium/src/plugins/tables/childrenViews.js\":\"b7a28f5988666575\",\"/knowledge-medium/src/plugins/tables/columns.js\":\"8309852384fb40a7\",\"/knowledge-medium/src/plugins/tables/controller.js\":\"7d729b4a6281a0b8\",\"/knowledge-medium/src/plugins/tables/convert.js\":\"d566afbd330ee0ca\",\"/knowledge-medium/src/plugins/tables/dataExtension.js\":\"8025fb59eff1886d\",\"/knowledge-medium/src/plugins/tables/index.js\":\"aa26ccca8af2e88d\",\"/knowledge-medium/src/plugins/tables/keys.js\":\"c8f18eaaf75410f0\",\"/knowledge-medium/src/plugins/tables/model.js\":\"3f4290c3b4ed2ad5\",\"/knowledge-medium/src/plugins/tables/query/QueryText.js\":\"e5edfa7c05f75849\",\"/knowledge-medium/src/plugins/tables/query/backfill.js\":\"c16d791f674bdafe\",\"/knowledge-medium/src/plugins/tables/query/completion.js\":\"181821ecdea3c75f\",\"/knowledge-medium/src/plugins/tables/query/format.js\":\"f01fac041e366173\",\"/knowledge-medium/src/plugins/tables/query/parse.js\":\"e2b7e94010ce8fe4\",\"/knowledge-medium/src/plugins/tables/query/queryValue.js\":\"98270bcf827cde5f\",\"/knowledge-medium/src/plugins/tables/query/registrations.js\":\"8291a8d414c9a1a7\",\"/knowledge-medium/src/plugins/tables/query/source.js\":\"ea05f54ccf96e231\",\"/knowledge-medium/src/plugins/tables/registry.js\":\"8cfa9b2855f0c8b2\",\"/knowledge-medium/src/plugins/tables/rowGutter.js\":\"e970eaff8aec4838\",\"/knowledge-medium/src/plugins/tables/rowVerbs.js\":\"bd48a12076c13cda\",\"/knowledge-medium/src/plugins/tables/schema.js\":\"c53804c95b96203b\",\"/knowledge-medium/src/plugins/tables/sort.js\":\"df7fc1ffadb7189c\",\"/knowledge-medium/src/plugins/theme-toggle/effect.js\":\"4aa6582a2bf61180\",\"/knowledge-medium/src/plugins/theme-toggle/index.js\":\"98fd300d7cc686ce\",\"/knowledge-medium/src/plugins/theme-toggle/theme.js\":\"e95798c57cc266fa\",\"/knowledge-medium/src/plugins/todo/actions.js\":\"1f506338475c33cd\",\"/knowledge-medium/src/plugins/todo/dataExtension.js\":\"6a981a1ea66d58ab\",\"/knowledge-medium/src/plugins/todo/index.js\":\"6cede06bad14ded5\",\"/knowledge-medium/src/plugins/todo/schema.js\":\"1b28211b6379ea9e\",\"/knowledge-medium/src/plugins/touch-selection/TouchSelectionLayer.js\":\"5d0d4a3d5774356a\",\"/knowledge-medium/src/plugins/touch-selection/actions.js\":\"ad0edc4763b28270\",\"/knowledge-medium/src/plugins/touch-selection/defaultItems.js\":\"a15cddca5779c307\",\"/knowledge-medium/src/plugins/touch-selection/facet.js\":\"236ce262cae0e567\",\"/knowledge-medium/src/plugins/touch-selection/holdRecognizer.js\":\"1e0d504c863522bf\",\"/knowledge-medium/src/plugins/touch-selection/index.js\":\"172c05eac6c44c20\",\"/knowledge-medium/src/plugins/update-indicator/UpdateIndicator.js\":\"908ce2261c9d8780\",\"/knowledge-medium/src/plugins/update-indicator/index.js\":\"eb71ad7517102446\",\"/knowledge-medium/src/plugins/update-indicator/loadTimes.js\":\"27550063664b5deb\",\"/knowledge-medium/src/plugins/video-player/VideoNotesRenderer.js\":\"9806f4b05faf978b\",\"/knowledge-medium/src/plugins/video-player/VideoPlayerRenderer.js\":\"f34986e3b3b51a4e\",\"/knowledge-medium/src/plugins/video-player/VideoTimeStamp.js\":\"66fa9b174550797a\",\"/knowledge-medium/src/plugins/video-player/actions.js\":\"2ef09393cace7a37\",\"/knowledge-medium/src/plugins/video-player/index.js\":\"27caaf36b0cad266\",\"/knowledge-medium/src/plugins/video-player/markdown.js\":\"ca37fd36be6b11e1\",\"/knowledge-medium/src/plugins/video-player/notes.js\":\"14efadb30f0c1e94\",\"/knowledge-medium/src/plugins/video-player/registry.js\":\"9ac34d868c4b0415\",\"/knowledge-medium/src/plugins/video-player/remark-timestamps.js\":\"6cf27099d66c788f\",\"/knowledge-medium/src/plugins/video-player/view.js\":\"36f81edf59cd9564\",\"/knowledge-medium/src/plugins/vim-link-hints/LinkHints.js\":\"1f78c1971eedf40b\",\"/knowledge-medium/src/plugins/vim-link-hints/index.js\":\"6e009de635d408bd\",\"/knowledge-medium/src/plugins/vim-link-hints/model.js\":\"4173509e0e870aec\",\"/knowledge-medium/src/plugins/vim-link-hints/settings.js\":\"2af84472e3d1d42b\",\"/knowledge-medium/src/plugins/vim-normal-mode/actions.js\":\"1cb8d0595af62e62\",\"/knowledge-medium/src/plugins/vim-normal-mode/index.js\":\"bce8e9eeabd81b3b\",\"/knowledge-medium/src/plugins/vim-normal-mode/interactions.js\":\"5a364403c35f0316\",\"/knowledge-medium/src/plugins/workspace-header/index.js\":\"02e21eed58f679e8\",\"/knowledge-medium/src/registerServiceWorker.js\":\"1a16d0fc26193c9e\",\"/knowledge-medium/src/requestPersistentStorage.js\":\"61dd6008d0466b1f\",\"/knowledge-medium/src/services/authRequestDeadline.js\":\"50199218acce5a06\",\"/knowledge-medium/src/services/authStorage.js\":\"725f5c2c7d8a3030\",\"/knowledge-medium/src/services/powersync.js\":\"296c279bba4cef96\",\"/knowledge-medium/src/services/supabase.js\":\"1e6b08a61ff8a05a\",\"/knowledge-medium/src/services/uploadErrorClassifier.js\":\"ae9545547ab4be85\",\"/knowledge-medium/src/shortcuts/ActiveContexts.js\":\"2568f4e2902a3f15\",\"/knowledge-medium/src/shortcuts/HotkeyReconciler.js\":\"a4c1f0fb0a56ee1b\",\"/knowledge-medium/src/shortcuts/WipeLocalDataDialog.js\":\"c0fafbc669084efc\",\"/knowledge-medium/src/shortcuts/actionDispatch.js\":\"92bf349d08d90061\",\"/knowledge-medium/src/shortcuts/actionKeyHints.js\":\"108bae1f531c0950\",\"/knowledge-medium/src/shortcuts/actionRefItems.js\":\"0d38f4052f6081a0\",\"/knowledge-medium/src/shortcuts/applyKeybindingOverrides.js\":\"b6ca1dbf6acd0212\",\"/knowledge-medium/src/shortcuts/blockActions.js\":\"bf6f1883b5bb1062\",\"/knowledge-medium/src/shortcuts/blockMergeGesture.js\":\"7ffc4861c2d61463\",\"/knowledge-medium/src/shortcuts/canonicalizeChord.js\":\"eeaecbd64bafda10\",\"/knowledge-medium/src/shortcuts/defaultContexts.js\":\"f9b6d740aca1d79c\",\"/knowledge-medium/src/shortcuts/defaultShortcuts.js\":\"404e1ea785de535b\",\"/knowledge-medium/src/shortcuts/effectiveActions.js\":\"f4765876582e77b1\",\"/knowledge-medium/src/shortcuts/formatChord.js\":\"cd040dc445dac6c9\",\"/knowledge-medium/src/shortcuts/gestureAction.js\":\"e569f1da7000bdeb\",\"/knowledge-medium/src/shortcuts/gestureBinding.js\":\"6563d799db31ff26\",\"/knowledge-medium/src/shortcuts/holdRegistry.js\":\"71523f183ee4be1b\",\"/knowledge-medium/src/shortcuts/keybindingConflicts.js\":\"a8ac4414efe14d79\",\"/knowledge-medium/src/shortcuts/keybindingOverrides.js\":\"932da49b80d9282a\",\"/knowledge-medium/src/shortcuts/pointerAction.js\":\"f3431c6f95711db2\",\"/knowledge-medium/src/shortcuts/resolve.js\":\"922090a61600611e\",\"/knowledge-medium/src/shortcuts/runAction.js\":\"104056c64b57a40e\",\"/knowledge-medium/src/shortcuts/sequenceMatcher.js\":\"256b9a5b38b3a52b\",\"/knowledge-medium/src/shortcuts/types.js\":\"c4ff196d77b1cc31\",\"/knowledge-medium/src/shortcuts/useActionContext.js\":\"fc88c5cc15c8f127\",\"/knowledge-medium/src/shortcuts/useActionDiscovery.js\":\"b67c354dbb07054d\",\"/knowledge-medium/src/shortcuts/utils.js\":\"9c9cf891d2c764ae\",\"/knowledge-medium/src/sw/assets.js\":\"d651b7a0d2026416\",\"/knowledge-medium/src/sw/bootStore.js\":\"f2a137c446a8646c\",\"/knowledge-medium/src/sw/previewDatabases.js\":\"603caba441c3f60a\",\"/knowledge-medium/src/sync/byteTransform.js\":\"354b16b783922e4f\",\"/knowledge-medium/src/sync/conversion/attachmentCleaner.js\":\"af22bbe1ada68484\",\"/knowledge-medium/src/sync/conversion/bundle/attachmentParts.js\":\"89dc52871bf13dcd\",\"/knowledge-medium/src/sync/conversion/bundle/bundleParts.js\":\"21b8ca0a4c2ba31f\",\"/knowledge-medium/src/sync/conversion/bundle/bundleRecord.js\":\"9975a99031fde57d\",\"/knowledge-medium/src/sync/conversion/bundle/manifest.js\":\"55f10d9cf2f7ea2e\",\"/knowledge-medium/src/sync/conversion/bundle/takeBundle.js\":\"195074e598286272\",\"/knowledge-medium/src/sync/conversion/bundle/verifyBundle.js\":\"c730b7b1d3d9c38e\",\"/knowledge-medium/src/sync/conversion/cleaningStage.js\":\"4d16c07ff297c261\",\"/knowledge-medium/src/sync/conversion/conversionAttachments.js\":\"e3b0c44298fc1c14\",\"/knowledge-medium/src/sync/conversion/conversionKey.js\":\"77787b10d66d7ae2\",\"/knowledge-medium/src/sync/conversion/conversionServer.js\":\"3ef48c208677dfe9\",\"/knowledge-medium/src/sync/conversion/flip.js\":\"8d8e30c68921404d\",\"/knowledge-medium/src/sync/conversion/flipAttempts.js\":\"274365b518b71df2\",\"/knowledge-medium/src/sync/conversion/pages.js\":\"2a2c044d9d3edc09\",\"/knowledge-medium/src/sync/conversion/preflight.js\":\"b371ef73ee1a749a\",\"/knowledge-medium/src/sync/conversion/reseal.js\":\"bbf086df0c9e48d2\",\"/knowledge-medium/src/sync/conversion/runConversion.js\":\"414a2edbe9897d8a\",\"/knowledge-medium/src/sync/conversion/runLock.js\":\"5a0b46db6eb884f1\",\"/knowledge-medium/src/sync/conversion/sealing.js\":\"ed32e6b316c0dd3b\",\"/knowledge-medium/src/sync/conversion/sealingStage.js\":\"c18c10750b0a5578\",\"/knowledge-medium/src/sync/conversion/stage.js\":\"a9c245dcc9b0ab45\",\"/knowledge-medium/src/sync/conversion/verifyReseal.js\":\"69a5a8d3cc59d3fc\",\"/knowledge-medium/src/sync/crypto/aad.js\":\"0d003c5a6344cd8f\",\"/knowledge-medium/src/sync/crypto/aead.js\":\"ed9d7345fa905c79\",\"/knowledge-medium/src/sync/crypto/base32.js\":\"5f4338371df05cc8\",\"/knowledge-medium/src/sync/crypto/base64url.js\":\"011631bdcca218b3\",\"/knowledge-medium/src/sync/crypto/binaryEnvelope.js\":\"69fcb53583d59254\",\"/knowledge-medium/src/sync/crypto/byteAead.js\":\"e35e68564305ded3\",\"/knowledge-medium/src/sync/crypto/canary.js\":\"731dc89edc29d2ba\",\"/knowledge-medium/src/sync/crypto/contentHash.js\":\"ae411dca18a6fe70\",\"/knowledge-medium/src/sync/crypto/contentKey.js\":\"71316c0616f45702\",\"/knowledge-medium/src/sync/crypto/derivedIdNamespace.js\":\"c7ade8ec41d8e01a\",\"/knowledge-medium/src/sync/crypto/envelope.js\":\"2709911e81eb695c\",\"/knowledge-medium/src/sync/crypto/hex.js\":\"14c7d4024390d322\",\"/knowledge-medium/src/sync/crypto/sha256Hex.js\":\"ee3854fa9833ca49\",\"/knowledge-medium/src/sync/crypto/workspaceKey.js\":\"0e04350e6e493cad\",\"/knowledge-medium/src/sync/keys/conversionState.js\":\"d23b363f0922ebeb\",\"/knowledge-medium/src/sync/keys/flows/createEncryptedWorkspace.js\":\"c34c2496aa55d987\",\"/knowledge-medium/src/sync/keys/flows/pastedKey.js\":\"f77077e3f3c24d07\",\"/knowledge-medium/src/sync/keys/flows/unlockWorkspaceWithKey.js\":\"bb203808f983c6ae\",\"/knowledge-medium/src/sync/keys/flows/upgradeWorkspacePin.js\":\"c1c1b6740d09a54d\",\"/knowledge-medium/src/sync/keys/keyStore.js\":\"86fe363d4d3f89a4\",\"/knowledge-medium/src/sync/keys/mintWorkspaceKey.js\":\"26b0c4b4e7563269\",\"/knowledge-medium/src/sync/keys/modePin.js\":\"16dfe8e1384bef04\",\"/knowledge-medium/src/sync/keys/openWorkspaceKeys.js\":\"7ef7df8314f0cdb7\",\"/knowledge-medium/src/sync/keys/resolveWorkspaceEntry.js\":\"25eeb1800eb2f1f5\",\"/knowledge-medium/src/sync/keys/resolver.js\":\"b07af711b6be33b1\",\"/knowledge-medium/src/sync/keys/workspaceAccess.js\":\"6428d326c3c5f505\",\"/knowledge-medium/src/sync/transform.js\":\"83fb8d8dcfd48f71\",\"/knowledge-medium/src/themeBootDefaults.js\":\"86e03d3449625882\",\"/knowledge-medium/src/types.js\":\"9cee0ead95b58152\",\"/knowledge-medium/src/utils/ClientLocalSettings.js\":\"415b5bed88bd1743\",\"/knowledge-medium/src/utils/abortableSleep.js\":\"f58c053b94c53e94\",\"/knowledge-medium/src/utils/array.js\":\"0bce7a9c3b2454da\",\"/knowledge-medium/src/utils/backlinkAutocomplete.js\":\"012e71aae9c913a6\",\"/knowledge-medium/src/utils/blockCrumbs.js\":\"fb413ec84003d60d\",\"/knowledge-medium/src/utils/blockrefAutocomplete.js\":\"f388875b06a2a488\",\"/knowledge-medium/src/utils/cadencedIdleJob.js\":\"5b69fd95ed050a6b\",\"/knowledge-medium/src/utils/callbackSet.js\":\"7472a16a93a7ad9b\",\"/knowledge-medium/src/utils/clientId.js\":\"c40f16a621da3deb\",\"/knowledge-medium/src/utils/codemirror.js\":\"c05338464efeab56\",\"/knowledge-medium/src/utils/codemirrorCompletion.js\":\"6ec5907d016ee590\",\"/knowledge-medium/src/utils/copy.js\":\"4be791f48ce6aa05\",\"/knowledge-medium/src/utils/crc32.js\":\"a2f3a14d825a8b66\",\"/knowledge-medium/src/utils/dailyPage.js\":\"1cec711c6ccb4ca5\",\"/knowledge-medium/src/utils/dbForensics.js\":\"b0a0ac3e0b247c2f\",\"/knowledge-medium/src/utils/dbForensicsHooks.js\":\"c12c770442249e89\",\"/knowledge-medium/src/utils/deleteBlockThroughUi.js\":\"c90af8b7366a6a47\",\"/knowledge-medium/src/utils/dialogs.js\":\"8dcfce02c56383fe\",\"/knowledge-medium/src/utils/dom.js\":\"e027619af52628bc\",\"/knowledge-medium/src/utils/downloadBlob.js\":\"70e098659737cac0\",\"/knowledge-medium/src/utils/drawnWalk.js\":\"f0be37e7ec9ee5f9\",\"/knowledge-medium/src/utils/exportSqliteDb.js\":\"6b180c15e3b2c78f\",\"/knowledge-medium/src/utils/fileSystemAccess.js\":\"5212d0e98cb3130d\",\"/knowledge-medium/src/utils/flipSlide.js\":\"e4314541ab222bad\",\"/knowledge-medium/src/utils/fnv1a.js\":\"fa9cf23be9c05aec\",\"/knowledge-medium/src/utils/formatBytes.js\":\"8e46cb22b224d514\",\"/knowledge-medium/src/utils/fuzzyRank.js\":\"273561756d99b8b4\",\"/knowledge-medium/src/utils/idbKeyedStore.js\":\"c7f614be05a7ca11\",\"/knowledge-medium/src/utils/idleCallbackPolyfill.js\":\"2adef45168740fa9\",\"/knowledge-medium/src/utils/keyboardAwareScroll.js\":\"651438b2af7008a3\",\"/knowledge-medium/src/utils/keyboardViewport.js\":\"1dfe86abc173c833\",\"/knowledge-medium/src/utils/lastWorkspace.js\":\"93edc261bdbf19a1\",\"/knowledge-medium/src/utils/layoutColumns.js\":\"52a4b268fe7f7a5e\",\"/knowledge-medium/src/utils/layoutSessionDom.js\":\"eacd33b299b5856d\",\"/knowledge-medium/src/utils/layoutSessionId.js\":\"865fe768588d937b\",\"/knowledge-medium/src/utils/linkClickGestures.js\":\"94ad38a4311c9e5c\",\"/knowledge-medium/src/utils/linkTargetAutocomplete.js\":\"7d4b6103b016d6ee\",\"/knowledge-medium/src/utils/localDbCorruption.js\":\"1fd612633c8f24a8\",\"/knowledge-medium/src/utils/localDbRecovery.js\":\"a3238acd9ad22cb3\",\"/knowledge-medium/src/utils/markdownParser.js\":\"6f48db19924e4b97\",\"/knowledge-medium/src/utils/memoize.js\":\"133680cc7cfc384a\",\"/knowledge-medium/src/utils/nameFieldCommit.js\":\"ab262cb4b1c914c1\",\"/knowledge-medium/src/utils/nameList.js\":\"72d6957b251e9aac\",\"/knowledge-medium/src/utils/navigation.js\":\"6f10289230390c8a\",\"/knowledge-medium/src/utils/omnilinerNamespace.js\":\"695ba930e2cfe6a8\",\"/knowledge-medium/src/utils/opfsPageScan.js\":\"b97f6d0023ec96e8\",\"/knowledge-medium/src/utils/panelClearance.js\":\"789f4cca4ce3e2ab\",\"/knowledge-medium/src/utils/panelHistory.js\":\"ecd1f70934177778\",\"/knowledge-medium/src/utils/panelLanes.js\":\"ec68b8900d3e9adf\",\"/knowledge-medium/src/utils/panelLayoutProjection.js\":\"7fe0f64c53297970\",\"/knowledge-medium/src/utils/panelScrollAnchor.js\":\"6ab7ac1e7c9f2571\",\"/knowledge-medium/src/utils/panelUrlFlags.js\":\"a208213d43e1358b\",\"/knowledge-medium/src/utils/platform.js\":\"28fffbd47a274db3\",\"/knowledge-medium/src/utils/pluralize.js\":\"71f245593b7e17d0\",\"/knowledge-medium/src/utils/propertyCreation.js\":\"67cb2f17f5209a93\",\"/knowledge-medium/src/utils/propertyNavigation.js\":\"9eb9eafa01cfc2cc\",\"/knowledge-medium/src/utils/propertyValueContext.js\":\"c8c98a02156912c3\",\"/knowledge-medium/src/utils/react.js\":\"586280fc173e3f46\",\"/knowledge-medium/src/utils/relativeDate.js\":\"213e77f914b0897e\",\"/knowledge-medium/src/utils/relativeTime.js\":\"4a5721cbe3f2097f\",\"/knowledge-medium/src/utils/renderScope.js\":\"3738fc58e8f1bc95\",\"/knowledge-medium/src/utils/resolvedThenable.js\":\"bb0e83f58501c2fc\",\"/knowledge-medium/src/utils/routing.js\":\"9ef53fb36e0585f1\",\"/knowledge-medium/src/utils/safeMode.js\":\"0a515109681cc0a7\",\"/knowledge-medium/src/utils/scheduleIdle.js\":\"41dcce3a6ca509fd\",\"/knowledge-medium/src/utils/screenWakeLock.js\":\"2074033acb3ef22d\",\"/knowledge-medium/src/utils/selection.js\":\"51857bdfff86c394\",\"/knowledge-medium/src/utils/softKeyboardGrab.js\":\"009002e1501df0e4\",\"/knowledge-medium/src/utils/startupTimeline.js\":\"d33408466d63d1e8\",\"/knowledge-medium/src/utils/state.js\":\"4a0e39ced6fa1156\",\"/knowledge-medium/src/utils/string.js\":\"f74dabe3376a9cb5\",\"/knowledge-medium/src/utils/surfaceZoom.js\":\"16424c346a6d8441\",\"/knowledge-medium/src/utils/templateLiterals.js\":\"916ff48997098807\",\"/knowledge-medium/src/utils/time.js\":\"8b149ece3ad8975b\",\"/knowledge-medium/src/utils/toast.js\":\"bd7f64d44def5b02\",\"/knowledge-medium/src/utils/toggleStore.js\":\"6373bbdf945d2562\",\"/knowledge-medium/src/utils/types.js\":\"5fe1aac1cd4da1e6\",\"/knowledge-medium/src/utils/untilStopped.js\":\"50f7fd6c1ed18789\",\"/knowledge-medium/src/utils/userActivity.js\":\"a1ec8d04958f6d45\",\"/knowledge-medium/src/utils/viewTransition.js\":\"4d26b650e4a68a05\",\"/knowledge-medium/src/utils/viewport.js\":\"fca7312767a6679a\",\"/knowledge-medium/src/utils/webLock.js\":\"a7a213b89a7df769\",\"/knowledge-medium/src/utils/workspaceRecovery.js\":\"50cfa26cf5c33435\",\"/knowledge-medium/src/utils/workspaceSnapshotStore.js\":\"3c8cb1c30d2ccb65\",\"/knowledge-medium/src/utils/zipArchive.js\":\"30eb8d93892304ba\",\"/knowledge-medium/src/vendor/react-compiler-runtime.js\":\"327c8cfccd10234f\",\"/knowledge-medium/src/vendor/react-dom-client.js\":\"1ef4b92489727b98\",\"/knowledge-medium/src/vendor/react-dom-server-edge.js\":\"32dc3dbe99beec3e\",\"/knowledge-medium/src/vendor/react-dom-server.js\":\"276f4d3646c10fca\",\"/knowledge-medium/src/vendor/react-dom-static-edge.js\":\"14fc8126a580dd1e\",\"/knowledge-medium/src/vendor/react-dom-static.js\":\"5f04f8156c8ce481\",\"/knowledge-medium/src/vendor/react-dom-test-utils.js\":\"b20cdce214af8f23\",\"/knowledge-medium/src/vendor/react-dom.js\":\"34fd41a1c53571c4\",\"/knowledge-medium/src/vendor/react-jsx-dev-runtime.js\":\"f14f34883c35367e\",\"/knowledge-medium/src/vendor/react-jsx-runtime.js\":\"1f9d0305506197d4\",\"/knowledge-medium/src/vendor/react.js\":\"ae8e73f5bbc4e61e\",\"/knowledge-medium/vite.svg\":\"4a748afd443918bb\",\"/knowledge-medium/wa-sqlite-async.wasm\":\"3b14f2a6854e2577\",\"/knowledge-medium/wa-sqlite.wasm\":\"d56db36a8dd12f89\"}")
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
